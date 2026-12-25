/** When a run's conversation is compacted: by its model's real window and by what its product chose. @module */
import type { Session } from '@deepseek-ai/dsh-session'
import type { Snapshot } from './client.ts'

/** The limits `dsh-compaction-basic` takes for one session (the service is not a dependency of this package). */
export interface SessionLimits {
  readonly contextWindow?: number
  readonly outputTokens?: number
  readonly windowCap?: number
  readonly thresholdRatio?: number
}

/** A compaction engine that takes limits per session. */
export interface CompactionLimiter {
  limitSession(session: Session, limits: SessionLimits): void
}

/**
 * Whether a compaction service takes limits per session, as `dsh-compaction-basic` does.
 * @param service - the context's compaction service, if any.
 * @returns true when it has `limitSession`.
 */
export function limitsSessions(service: unknown): service is CompactionLimiter {
  return typeof service === 'object' && service !== null && 'limitSession' in service
    && typeof service.limitSession === 'function'
}

/**
 * A relayed run whose caller named no limits: the relay's one alias stands for any model, so assume a small window and
 * compact at 32768 tokens (the cap times the default ratio of 0.8).
 */
const UNSTATED: SessionLimits = { contextWindow: 131_072, outputTokens: 32_768, windowCap: 40_960 }

/**
 * The compaction limits of a run's session.
 * @param snapshot - the run's resolved preset.
 * @param relayed - whether its model calls go through the server's relay, whose alias declares no real window.
 * @returns limits for the engine; without any choice, an unrelayed run follows its model's declared capacity.
 */
export function sessionLimits(snapshot: Pick<Snapshot, 'model_limits' | 'compaction'>, relayed: boolean): SessionLimits {
  const { model_limits: model, compaction } = snapshot
  const base = !relayed
    ? {}
    : model === undefined
      ? UNSTATED
      : { contextWindow: model.context_window_tokens, outputTokens: model.max_output_tokens }
  const caps = [base.windowCap, compaction?.window_tokens].filter(cap => cap !== undefined)
  return {
    ...base,
    ...(caps.length === 0 ? {} : { windowCap: Math.min(...caps) }),
    ...(compaction?.ratio === undefined ? {} : { thresholdRatio: compaction.ratio }),
  }
}
