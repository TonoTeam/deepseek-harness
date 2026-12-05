/** Runs DSH Turns on claimed PostgreSQL connections and recovers from committed Session events. @module */
import { setTimeout as delay } from 'node:timers/promises'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-tools'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { attemptSession, type ClaimedRun, type Run, type RunDatabase } from './database.ts'
import type { PostgresPersistence } from './persistence.ts'

interface WorkerOptions {
  provider: string
  model: string
  pollMs: number
  maxAttempts: number
  concurrency?: number
  reasoningEffort?: ReasoningEffortId
  setup?: (ctx: Context, run: Run, agent: Agent) => void
}

interface Outcome {
  status: 'done' | 'failed' | 'cancelled'
  value: string | null
}

function outcome(events: readonly SessionEvent[]): Outcome | undefined {
  const end = events.findLast(event => event.type === 'turn/end')?.data.reason
  if (end === undefined || end.kind === 'interrupted') return undefined
  if (end.kind === 'aborted') return end.reason.kind === 'user' ? { status: 'cancelled', value: null } : undefined
  if (end.kind === 'completed') {
    const message = events.findLast(event => event.type === 'assistant/message')?.data.message
    const text = message?.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('')
    if (text) return { status: 'done', value: text }
    return { status: 'failed', value: 'DURABLE_EMPTY_RESULT' }
  }
  return { status: 'failed', value: end.kind === 'error' ? end.error.code : end.kind }
}

/** Claims independent logical Sessions and settles Runs from their committed DSH events. */
export class RunWorker {
  private readonly stop = new AbortController()
  private readonly work: Promise<void>
  private readonly watch: Promise<void>
  private readonly stopStream: () => void
  private readonly active = new Map<string, Promise<void>>()
  private readonly agents = new Map<string, Agent>()
  private readonly drafts = new WeakMap<Agent, { text: string }>()

  constructor(private readonly ctx: Context, private readonly database: RunDatabase,
    private readonly persistence: PostgresPersistence, private readonly options: WorkerOptions) {
    this.stopStream = ctx.on('agent/assistant-stream', ({ agent, frame }) => {
      const draft = this.drafts.get(agent)
      if (draft === undefined) return
      if (frame.type === 'start') draft.text = ''
      if (frame.type === 'chunk' && frame.chunk.type === 'text-delta') draft.text = (draft.text + frame.chunk.text).slice(0, 65536)
    })
    this.work = this.loop()
    this.watch = this.watchCancellation()
  }

  /**
   * Stop accepting Runs and cancel the active generation.
   * @returns resolves after the Run lock is released.
   */
  async close(): Promise<void> {
    this.stop.abort()
    const outcomes = await Promise.allSettled([this.work, this.watch])
    this.stopStream()
    const errors: unknown[] = []
    for (const outcome of outcomes) {
      if (outcome.status === 'rejected') errors.push(outcome.reason)
    }
    if (errors.length > 0) throw new AggregateError(errors, 'Durable Worker shutdown failed')
  }

  private async watchCancellation(): Promise<void> {
    const { signal } = this.stop
    while (!signal.aborted) {
      const ids = [...this.agents.keys()]
      if (ids.length > 0) {
        try {
          const cancelled = await this.database.cancelled(ids)
          for (const id of cancelled) this.agents.get(id)?.cancel({ kind: 'user' })
        } catch (error) {
          this.ctx.logger.warn('Durable Run cancellation checks failed.', error)
          for (const id of ids) this.agents.get(id)?.cancel({ kind: 'hook', reason: 'Durable Run monitoring failed' })
        }
      }
      await delay(this.options.pollMs, undefined, { signal }).catch((error: unknown) => {
        if (!signal.aborted) throw error
      })
    }
  }

  private async loop(): Promise<void> {
    const { signal } = this.stop
    const concurrency = this.options.concurrency ?? 1
    try {
      while (!signal.aborted) {
        if (this.active.size >= concurrency) {
          await Promise.race(this.active.values())
          continue
        }
        try {
          const claims = await this.database.claim([...this.active.keys()], concurrency - this.active.size)
          for (const claim of claims) {
            const work = this.runClaim(claim, signal).finally(() => { this.active.delete(claim.run.id) })
            this.active.set(claim.run.id, work)
          }
          if (claims.length > 0) continue
        } catch (error) {
          this.ctx.logger.warn('Durable Worker could not claim a Run.', error)
        }
        await delay(this.options.pollMs, undefined, { signal }).catch((error: unknown) => {
          if (!signal.aborted) throw error
        })
      }
    } finally {
      await Promise.allSettled(this.active.values())
    }
  }

  private async runClaim(claim: ClaimedRun, signal: AbortSignal): Promise<void> {
    try {
      try {
        signal.throwIfAborted()
        await this.execute(claim, signal)
      } finally {
        await claim.release()
      }
    } catch (error) {
      if (!signal.aborted) {
        this.ctx.logger.warn('Durable Run could not settle. Recovery will read the committed Run and Session.', error)
      }
    }
  }

  private async execute(claim: ClaimedRun, signal: AbortSignal): Promise<void> {
    if (claim.run.cancelled) return this.database.finish(claim, 'cancelled', null)
    const previous = claim.run.attempt > 0 ? await this.readOutcome(claim.run) : undefined
    if (previous !== undefined) return this.database.finish(claim, previous.status, previous.value)
    // Tool-enabled test compositions do not replay uncertain side effects.
    const attempts = this.options.setup === undefined ? this.options.maxAttempts : 1
    if (claim.run.attempt >= attempts) {
      return this.database.finish(claim, 'failed', 'DURABLE_ATTEMPTS_EXHAUSTED')
    }
    const run = await this.database.next(claim)
    if (run.cancelled) return this.database.finish(claim, 'cancelled', null)
    const sessionId = attemptSession(run)
    const unbind = this.persistence.bind(sessionId, claim.connection)
    const active = AbortSignal.any([signal, claim.signal])
    try {
      const handle = await this.ctx.agents.create({
        sessionId,
        agentOptions: { provider: this.options.provider, model: this.options.model, reasoningEffort: this.options.reasoningEffort },
        signal: active,
        setup: (ctx, agent) => {
          if (this.options.setup === undefined) ctx.tools.restrict({ allow: [] })
          else this.options.setup(ctx, run, agent)
        },
      })
      try {
        await this.generate(claim, handle.agent, run, active)
        const settled = await this.readOutcome(run)
        if (settled !== undefined) await this.database.finish(claim, settled.status, settled.value)
      } finally {
        await handle.dispose()
      }
    } finally {
      unbind()
    }
  }

  private async readOutcome(run: Run): Promise<Outcome | undefined> {
    const id = attemptSession(run)
    if (await this.persistence.stat(id) === undefined) return undefined
    await using handle = await this.persistence.open(id, 'read')
    return outcome((await handle.read()).events)
  }

  private async generate(claim: ClaimedRun, agent: Agent, run: Run, signal: AbortSignal): Promise<void> {
    const monitor = new AbortController()
    const watching = AbortSignal.any([signal, monitor.signal])
    const draft = { text: '' }
    let published = ''
    this.drafts.set(agent, draft)
    this.agents.set(run.id, agent)
    const stopAgent = () => { agent.cancel({ kind: 'disposed' }) }
    signal.addEventListener('abort', stopAgent, { once: true })
    let checking: Promise<void> | undefined
    try {
      signal.throwIfAborted()
      if (await this.database.isCancelled(run.id)) return
      signal.throwIfAborted()
      agent.followup(createUserMessage({ content: [{ type: 'text', text: run.prompt }], source: { kind: 'user' } }))
      checking = (async () => {
        while (!watching.aborted) {
          if (draft.text !== published) {
            const current = draft.text
            await this.database.publishDraft(claim, run, current)
            published = current
          }
          await delay(this.options.pollMs, undefined, { signal: watching })
        }
      })().catch((error: unknown) => {
        if (watching.aborted) return
        agent.cancel({ kind: 'hook', reason: 'Durable Run monitoring failed' })
        this.ctx.logger.warn('Durable Run monitoring failed.', error)
      })
      await agent.whenIdle()
      await this.ctx.sessions.flush(agent.session)
    } finally {
      signal.removeEventListener('abort', stopAgent)
      this.agents.delete(run.id)
      this.drafts.delete(agent)
      monitor.abort()
      await checking
    }
  }
}
