/** DSH Session storage backed by the TonoAgent server; every write is fenced by the run's epoch. @module */
import type { Context } from '@deepseek-ai/cordis'
import { SessionId, SessionLogOffset, type SessionEvent, type SessionHeader } from '@deepseek-ai/dsh-session'
import {
  SessionAlreadyExistsError, SessionAlreadyOwnedError, SessionHandleClosedError, SessionOwnershipLostError,
  SessionPersistence, SessionPersistenceNotFoundError, SessionPersistenceRevision, SessionReadOnlyError,
  assertContiguous, assertStoredId, assertVersion, materializeAppendBatch, materializeCreateHeader, validateStoredEvents,
  type SessionAccess, type SessionHandle, type SessionHandleAppendOptions, type SessionHandleFlushOptions,
  type SessionHandleReadOptions, type SessionPersistenceCreateOptions, type SessionPersistenceListOptions,
  type SessionPersistenceOpenOptions, type SessionPersistenceStatOptions,
} from '@deepseek-ai/dsh-session-persistence'
import { WorkerApiError, type SeedRef, type WorkerClient } from './client.ts'

/** The run lease a Session's writes are fenced by. */
export interface Fence {
  readonly runId: string
  readonly epoch: number
  /** The Session is seeded with the first `count` events of another stored session; those are shared, not written. */
  readonly seed?: SeedRef | undefined
}

/** Stores one independent Session per run attempt on the TonoAgent server. */
export class ServerPersistence extends SessionPersistence {
  private readonly writers = new Map<SessionId, ServerHandle>()
  private readonly fences = new Map<SessionId, Fence>()

  constructor(ctx: Context, private readonly client: WorkerClient) {
    super(ctx)
    ctx.on('session/event', (session, event) => { this.writers.get(session.id)?.record(event) })
    ctx.on('session/flush', async (session) => { await this.writers.get(session.id)?.flush() })
    ctx.on('session/disposed', (session) => {
      void this.writers.get(session.id)?.close().catch((error: unknown) => {
        ctx.logger.warn('TonoAgent Session final drain failed.', error)
      })
    })
  }

  /**
   * Allow writes to `id` under a run lease.
   * @param id - the attempt Session.
   * @param fence - the run and epoch that own it.
   * @returns the release operation.
   */
  bind(id: SessionId, fence: Fence): () => void {
    this.fences.set(id, fence)
    return () => { this.fences.delete(id) }
  }

  /**
   * The worker stops: its agents end by clearing their queues, which must not be stored, since another worker goes on
   * with that input. Every open Session keeps what it recorded before, and records nothing more.
   */
  seal(): void {
    for (const writer of this.writers.values()) writer.seal()
  }

  async create(header: SessionHeader, options?: SessionPersistenceCreateOptions): Promise<SessionHandle> {
    const meta = materializeCreateHeader(header)
    assertVersion(meta)
    const inherited = SessionLogOffset(options?.inheritedEventCount ?? 0)
    if (meta.isSeeded || options?.parentSource !== undefined || inherited !== 0) {
      throw new TypeError('TonoAgent storage accepts only independent attempt Sessions')
    }
    const fence = this.fence(meta.id, options?.signal)
    try {
      await this.client.createSession(fence.runId, fence.epoch, meta.id, JSON.stringify(meta), fence.seed)
    } catch (error) {
      if (error instanceof WorkerApiError && error.code === 'session_exists') throw new SessionAlreadyExistsError(meta.id)
      if (error instanceof WorkerApiError && error.code === 'lease_lost') throw new SessionOwnershipLostError(meta.id)
      throw error
    }
    return this.register(meta, inherited, fence)
  }

  async open(id: SessionId, access: SessionAccess, options?: SessionPersistenceOpenOptions): Promise<SessionHandle> {
    options?.signal?.throwIfAborted()
    const fence = access === 'write' ? this.fence(id, options?.signal) : undefined
    const row = await this.client.statSession(id)
    if (row === undefined) throw new SessionPersistenceNotFoundError(id)
    const header = this.header(id, row.header)
    return fence === undefined
      ? new ServerHandle(this.client, header, SessionLogOffset(0), undefined, 0, () => {})
      : this.register(header, SessionLogOffset(0), fence)
  }

  async stat(id: SessionId, options?: SessionPersistenceStatOptions) {
    options?.signal?.throwIfAborted()
    const row = await this.client.statSession(id)
    if (row === undefined) return undefined
    return { header: this.header(id, row.header), revision: SessionPersistenceRevision(String(row.cursor)), eventCount: row.cursor }
  }

  async list(options?: SessionPersistenceListOptions) {
    options?.signal?.throwIfAborted()
    return []
  }

  async flush(): Promise<void> {
    const outcomes = await Promise.allSettled([...this.writers.values()].map(writer => writer.flush()))
    const errors = outcomes.flatMap(outcome => outcome.status === 'rejected' ? [outcome.reason as unknown] : [])
    if (errors.length > 0) throw new AggregateError(errors, 'TonoAgent Session flush failed')
  }

  private fence(id: SessionId, signal?: AbortSignal): Fence {
    signal?.throwIfAborted()
    if (this.writers.has(id)) throw new SessionAlreadyOwnedError(id)
    const fence = this.fences.get(id)
    if (fence === undefined) throw new SessionOwnershipLostError(id)
    return fence
  }

  private register(header: SessionHeader, inherited: SessionLogOffset, fence: Fence): SessionHandle {
    if (this.writers.has(header.id)) throw new SessionAlreadyOwnedError(header.id)
    const shared = fence.seed?.count ?? 0
    const handle = new ServerHandle(this.client, header, inherited, fence, shared, () => { this.writers.delete(header.id) })
    this.writers.set(header.id, handle)
    return handle
  }

  private header(id: SessionId, text: string): SessionHeader {
    const header = materializeCreateHeader(JSON.parse(text) as SessionHeader)
    assertStoredId(SessionId(id), header)
    assertVersion(header)
    return header
  }
}

class ServerHandle implements SessionHandle {
  private readonly pending: SessionEvent[] = []
  private sealed = false
  private operations: Promise<unknown> = Promise.resolve()
  private closing: Promise<void> | undefined

  constructor(private readonly client: WorkerClient, readonly header: SessionHeader, readonly inheritedEventCount: SessionLogOffset,
    private readonly fence: Fence | undefined, private readonly shared: number, private readonly unregister: () => void) {}

  get id() { return this.header.id }
  get access(): SessionAccess { return this.fence === undefined ? 'read' : 'write' }

  read(offset = 0, length?: number, options?: SessionHandleReadOptions) {
    return this.run('read', async () => {
      options?.signal?.throwIfAborted()
      const { events: rows } = await this.client.readEvents(this.id, offset, length)
      const events = rows.map(row => JSON.parse(row) as SessionEvent)
      assertContiguous(this.id, events, offset)
      return { events: validateStoredEvents(this.header, events), eventState: 'shared-frozen' as const }
    })
  }

  append(events: readonly SessionEvent[], options?: SessionHandleAppendOptions): Promise<void> {
    const batch = materializeAppendBatch(events)
    return this.run('append', async () => {
      options?.signal?.throwIfAborted()
      await this.write(batch)
    })
  }

  flush(options?: SessionHandleFlushOptions): Promise<void> {
    return this.run('flush', async () => {
      options?.signal?.throwIfAborted()
      await this.drain()
    })
  }

  record(event: SessionEvent): void {
    if (!this.sealed) this.pending.push(event)
  }

  seal(): void {
    this.sealed = true
    // An agent's own disposal may have cleared its queue a moment ago.
    for (let last = this.pending.at(-1); last?.type === 'agent/inbox/spliced' && last.data.outcome === 'canceled'; last = this.pending.at(-1)) {
      this.pending.pop()
    }
  }

  close(): Promise<void> {
    return this.closing ??= this.operations.then(async () => {
      try {
        if (this.fence !== undefined) await this.drain()
      } finally {
        this.unregister()
      }
    })
  }

  async [Symbol.asyncDispose](): Promise<void> { await this.close() }

  private run<T>(operation: string, task: () => Promise<T>): Promise<T> {
    if (this.closing !== undefined) return Promise.reject(new SessionHandleClosedError(this.id, operation))
    const next = this.operations.then(task)
    this.operations = next.catch(() => {})
    return next
  }

  private async drain(): Promise<void> {
    const size = this.pending.length
    await this.write(this.pending.slice(0, size))
    this.pending.splice(0, size)
  }

  private async write(all: readonly SessionEvent[]): Promise<void> {
    if (this.fence === undefined) throw new SessionReadOnlyError(this.id, 'append')
    // Seed events already stored in the shared prefix are not written again.
    const events = all.filter(event => event.seq >= this.shared)
    const first = events[0]
    if (first === undefined) return
    assertContiguous(this.id, events, first.seq)
    validateStoredEvents(this.header, [...events])
    try {
      await this.client.appendEvents(this.fence.runId, this.fence.epoch, this.id, first.seq, events.map(event => JSON.stringify(event)))
    } catch (error) {
      if (error instanceof WorkerApiError && error.code === 'lease_lost') throw new SessionOwnershipLostError(this.id)
      throw error
    }
  }
}
