/**
 * TonoAgent runtime worker plugin: a stateless DSH process that serves runs for every tenant and agent.
 * Configure with TONO_AGENT_URL, TONO_AGENT_WORKER_TOKEN and TONO_AGENT_WORKER_SLOTS.
 *
 * TONO_AGENT_ATTRIBUTION_HEADERS=1 adds the run's account and device to every model request (and, through
 * web-deepseek-api, every search and fetch) as `x-deepseek-harness-tono-account` / `-device`, so the model gateway
 * (TonoGate) bills each request to its user. Turn it on only when DEEPSEEK_BASE_URL points at TonoGate: the gateway
 * strips these headers, a provider reached directly would receive them.
 * @module
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-loop'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { z } from 'zod'
import { WorkerClient } from './client.ts'
import { ServerPersistence } from './persistence.ts'
import { TonoWorker } from './worker.ts'

export const name = 'tono-agent-worker'
export const inject = ['agentLoop', 'agents', 'attachments', 'sessions', 'tools']

const settings = z.object({
  TONO_AGENT_URL: z.string().url(),
  TONO_AGENT_WORKER_TOKEN: z.string().min(16),
  TONO_AGENT_WORKER_SLOTS: z.coerce.number().int().min(1).max(256).default(16),
  TONO_AGENT_WORKER_ID: z.string().min(1).optional(),
  TONO_AGENT_PROVIDER: z.string().default('deepseek-official'),
  TONO_AGENT_MODEL: z.string().default('deepseek-flash'),
  TONO_AGENT_REASONING_EFFORT: z.string().optional(),
  TONO_AGENT_ATTRIBUTION_HEADERS: z.enum(['0', '1', 'false', 'true']).default('0'),
  // Parking: a remote MCP call still running after PARK_AFTER_MS (0: never park) leaves its run waiting in memory
  // without a slot, for at most PARK_SECS; at most MAX_PARKED runs (default 4 per slot) wait so at once.
  TONO_AGENT_WORKER_PARK_AFTER_MS: z.coerce.number().int().min(0).max(60_000).default(2000),
  TONO_AGENT_WORKER_PARK_SECS: z.coerce.number().int().min(1).max(86_400).default(120),
  TONO_AGENT_WORKER_MAX_PARKED: z.coerce.number().int().min(0).max(4096).optional(),
  // Load: no new runs while the event loop was held up longer than MAX_LAG_MS in the last second (0: off) or the process uses more than
  // MAX_MEMORY of its memory limit (the container's); 5 points above that, parked runs are suspended.
  TONO_AGENT_WORKER_MAX_LAG_MS: z.coerce.number().int().min(0).max(60_000).default(250),
  TONO_AGENT_WORKER_MAX_MEMORY: z.coerce.number().min(0.1).max(0.95).default(0.8),
})

/** The part of `deepseekLlmApiExtensions` the worker uses (the service is not a dependency of this package). */
interface HeaderRegistry {
  registerHeader(name: string, provider: { value(request: { readonly sessionId?: string }): string | undefined }): unknown
}

export async function apply(ctx: Context): Promise<void> {
  const config = settings.parse(process.env)
  const client = new WorkerClient(config.TONO_AGENT_URL.replace(/\/$/, ''), config.TONO_AGENT_WORKER_TOKEN)
  const worker = new TonoWorker(ctx, client, new ServerPersistence(ctx, client), {
    workerId: config.TONO_AGENT_WORKER_ID,
    runtime: 'dsh',
    slots: config.TONO_AGENT_WORKER_SLOTS,
    provider: config.TONO_AGENT_PROVIDER,
    model: config.TONO_AGENT_MODEL,
    reasoningEffort: config.TONO_AGENT_REASONING_EFFORT === undefined ? undefined : ReasoningEffortId(config.TONO_AGENT_REASONING_EFFORT),
    parkAfterMs: config.TONO_AGENT_WORKER_PARK_AFTER_MS,
    parkSecs: config.TONO_AGENT_WORKER_PARK_SECS,
    maxParked: config.TONO_AGENT_WORKER_MAX_PARKED,
    maxLagMs: config.TONO_AGENT_WORKER_MAX_LAG_MS,
    maxMemory: config.TONO_AGENT_WORKER_MAX_MEMORY,
  })
  if (config.TONO_AGENT_ATTRIBUTION_HEADERS === '1' || config.TONO_AGENT_ATTRIBUTION_HEADERS === 'true') {
    ctx.inject(['deepseekLlmApiExtensions'], (child) => {
      const headers = (child as unknown as { deepseekLlmApiExtensions: HeaderRegistry }).deepseekLlmApiExtensions
      headers.registerHeader('x-deepseek-harness-tono-account', { value: request => worker.identity(request.sessionId)?.account })
      headers.registerHeader('x-deepseek-harness-tono-device', { value: request => worker.identity(request.sessionId)?.device })
    })
  }
  process.stderr.write(`tono-agent-worker: ${worker.workerId} ready with ${config.TONO_AGENT_WORKER_SLOTS} slots\n`)
  ctx.effect(() => async () => { await worker.close() }, 'tono-agent worker')
}
