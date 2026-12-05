/** Session event storage on the PostgreSQL connection that holds the Run lock. @module */
import type { Context } from '@deepseek-ai/cordis'
import type { Pool, PoolClient } from 'pg'
import { SessionId, SessionLogOffset, type SessionEvent, type SessionHeader } from '@deepseek-ai/dsh-session'
import {
  SessionAlreadyExistsError, SessionAlreadyOwnedError, SessionHandleClosedError, SessionOwnershipLostError,
  SessionPersistence, SessionPersistenceNotFoundError, SessionPersistenceRevision, SessionReadOnlyError,
  assertContiguous, assertStoredId, assertVersion, materializeAppendBatch, materializeCreateHeader, validateStoredEvents,
  type SessionAccess, type SessionHandle, type SessionHandleAppendOptions, type SessionHandleFlushOptions,
  type SessionHandleReadOptions, type SessionPersistenceCreateOptions, type SessionPersistenceListOptions,
  type SessionPersistenceOpenOptions, type SessionPersistenceStatOptions,
} from '@deepseek-ai/dsh-session-persistence'

interface StoredHeader {
  id: string
  header: string
  inherited: number
  cursor: number
}

/** Stores independent attempt Sessions on their Run lock connections. */
export class PostgresPersistence extends SessionPersistence {
  private readonly writers = new Map<SessionId, PostgresHandle>()
  private readonly connections = new Map<SessionId, PoolClient>()

  constructor(ctx: Context, private readonly pool: Pool) {
    super(ctx)
    ctx.on('session/event', (session, event) => { this.writers.get(session.id)?.pending.push(event) })
    ctx.on('session/flush', async (session) => { await this.writers.get(session.id)?.flush() })
    ctx.on('session/disposed', (session) => {
      void this.writers.get(session.id)?.close().catch((error: unknown) => {
        ctx.logger.warn('Durable Session final drain failed.', error)
      })
    })
  }

  /**
   * Attach an attempt identity to the connection that owns its write lock.
   * @param id - Session identity derived from the reserved attempt.
   * @param connection - the Run’s exclusive PostgreSQL connection.
   * @returns the release operation, called after the Agent closes its Session handle.
   */
  bind(id: SessionId, connection: PoolClient): () => void {
    this.connections.set(id, connection)
    return () => { this.connections.delete(id) }
  }

  async create(header: SessionHeader, options?: SessionPersistenceCreateOptions): Promise<SessionHandle> {
    const meta = materializeCreateHeader(header)
    assertVersion(meta)
    const inherited = SessionLogOffset(options?.inheritedEventCount ?? 0)
    if (meta.isSeeded || options?.parentSource !== undefined || inherited !== 0) {
      throw new TypeError('Durable Run storage accepts only independent attempt Sessions')
    }
    const connection = this.writer(meta.id, options?.signal)
    const { rowCount } = await connection.query(`
      INSERT INTO dsh_durable_sessions (id, header, inherited)
      VALUES ($1,$2,0) ON CONFLICT DO NOTHING`, [meta.id, JSON.stringify(meta)])
    if (rowCount === 0) throw new SessionAlreadyExistsError(meta.id)
    return this.register(meta, inherited, connection)
  }

  async open(id: SessionId, access: SessionAccess, options?: SessionPersistenceOpenOptions): Promise<SessionHandle> {
    options?.signal?.throwIfAborted()
    const connection = access === 'write' ? this.writer(id, options?.signal) : undefined
    const { rows } = await (connection ?? this.pool).query<StoredHeader>('SELECT * FROM dsh_durable_sessions WHERE id=$1', [id])
    const row = rows[0]
    if (row === undefined) throw new SessionPersistenceNotFoundError(id)
    const header = this.header(row)
    const inherited = SessionLogOffset(row.inherited)
    return connection === undefined
      ? new PostgresHandle(this.pool, header, inherited, undefined, () => {})
      : this.register(header, inherited, connection)
  }

  async stat(id: SessionId, options?: SessionPersistenceStatOptions) {
    options?.signal?.throwIfAborted()
    const { rows } = await this.pool.query<StoredHeader>('SELECT * FROM dsh_durable_sessions WHERE id=$1', [id])
    return rows[0] === undefined ? undefined : this.snapshot(rows[0])
  }

  async list(options?: SessionPersistenceListOptions) {
    options?.signal?.throwIfAborted()
    const { rows } = await this.pool.query<StoredHeader>('SELECT * FROM dsh_durable_sessions')
    return rows.map(row => this.snapshot(row))
  }

  async flush(): Promise<void> {
    const outcomes = await Promise.allSettled([...this.writers.values()].map(writer => writer.flush()))
    const errors: unknown[] = []
    for (const outcome of outcomes) {
      if (outcome.status === 'rejected') errors.push(outcome.reason)
    }
    if (errors.length > 0) throw new AggregateError(errors, 'PostgreSQL Session flush failed')
  }

  private writer(id: SessionId, signal?: AbortSignal): PoolClient {
    signal?.throwIfAborted()
    if (this.writers.has(id)) throw new SessionAlreadyOwnedError(id)
    const connection = this.connections.get(id)
    if (connection === undefined) throw new SessionOwnershipLostError(id)
    return connection
  }

  private register(header: SessionHeader, inherited: SessionLogOffset, connection: PoolClient): SessionHandle {
    if (this.writers.has(header.id)) throw new SessionAlreadyOwnedError(header.id)
    const handle = new PostgresHandle(this.pool, header, inherited, connection, () => { this.writers.delete(header.id) })
    this.writers.set(header.id, handle)
    return handle
  }

  private header(row: StoredHeader): SessionHeader {
    const header = materializeCreateHeader(JSON.parse(row.header) as SessionHeader)
    assertStoredId(SessionId(row.id), header)
    assertVersion(header)
    return header
  }

  private snapshot(row: StoredHeader) {
    return { header: this.header(row), revision: SessionPersistenceRevision(String(row.cursor)), eventCount: row.cursor }
  }
}

class PostgresHandle implements SessionHandle {
  readonly pending: SessionEvent[] = []
  private operations: Promise<unknown> = Promise.resolve()
  private closing: Promise<void> | undefined

  constructor(private readonly pool: Pool, readonly header: SessionHeader, readonly inheritedEventCount: SessionLogOffset,
    private readonly connection: PoolClient | undefined, private readonly unregister: () => void) {}

  get id() { return this.header.id }
  get access(): SessionAccess { return this.connection === undefined ? 'read' : 'write' }

  read(offset = 0, length?: number, options?: SessionHandleReadOptions) {
    return this.run('read', async () => {
      options?.signal?.throwIfAborted()
      const { rows } = await (this.connection ?? this.pool).query<{ event: string }>(`
        SELECT event FROM dsh_durable_events WHERE session=$1 AND seq >= $2 ORDER BY seq LIMIT $3`, [this.id, offset, length ?? null])
      const events = rows.map(row => JSON.parse(row.event) as SessionEvent)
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

  close(): Promise<void> {
    return this.closing ??= this.operations.then(async () => {
      try {
        if (this.connection !== undefined) await this.drain()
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

  private async write(events: readonly SessionEvent[]): Promise<void> {
    if (this.connection === undefined) throw new SessionReadOnlyError(this.id, 'append')
    const first = events[0]
    if (first === undefined) return
    assertContiguous(this.id, events, first.seq)
    validateStoredEvents(this.header, [...events])
    const { rowCount } = await this.connection.query(`
      WITH updated AS (
        UPDATE dsh_durable_sessions SET cursor = cursor + $3 WHERE id=$1 AND cursor=$2 RETURNING id
      ) INSERT INTO dsh_durable_events (session, seq, event)
      SELECT id, $2+CAST(num-1 AS integer), event FROM updated, unnest($4::text[]) WITH ORDINALITY AS e(event,num)`,
    [this.id, first.seq, events.length, events.map(event => JSON.stringify(event))])
    if (rowCount !== events.length) throw new SessionOwnershipLostError(this.id)
  }
}
