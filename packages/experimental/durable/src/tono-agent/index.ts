/**
 * TonoAgent runtime worker plugin: a stateless DSH process that serves runs for every tenant and agent.
 * Configure with TONO_AGENT_URL, TONO_AGENT_WORKER_TOKEN and TONO_AGENT_WORKER_SLOTS.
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
export const inject = ['agentLoop', 'agents', 'sessions', 'tools']

const settings = z.object({
  TONO_AGENT_URL: z.string().url(),
  TONO_AGENT_WORKER_TOKEN: z.string().min(16),
  TONO_AGENT_WORKER_SLOTS: z.coerce.number().int().min(1).max(256).default(16),
  TONO_AGENT_WORKER_ID: z.string().min(1).optional(),
  TONO_AGENT_PROVIDER: z.string().default('deepseek-official'),
  TONO_AGENT_MODEL: z.string().default('deepseek-flash'),
  TONO_AGENT_REASONING_EFFORT: z.string().optional(),
})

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
  })
  process.stderr.write(`tono-agent-worker: ${worker.workerId} ready with ${config.TONO_AGENT_WORKER_SLOTS} slots\n`)
  ctx.effect(() => async () => { await worker.close() }, 'tono-agent worker')
}
