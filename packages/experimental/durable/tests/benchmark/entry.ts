/** Isolated API and pooled file-task Worker used by the 10/100-user benchmark. */
import { readFileSync } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-loop'
import { ReasoningEffortId, type StreamChunk } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { Pool } from 'pg'
import { z } from 'zod'
import { RunDatabase } from '../../src/database.ts'
import { serve } from '../../src/http.ts'
import { PostgresPersistence } from '../../src/persistence.ts'
import { RunWorker } from '../../src/worker.ts'
import { attachCubeTools, type CubeToolTrace } from './cube-tools.ts'
import { attachReconciliationTool } from './reconciliation-tool.ts'

export const name = 'durable-file-benchmark'
export const inject = ['agentLoop', 'agents', 'sessions', 'tools']

const settings = z.object({
  DSH_DURABLE_ROLE: z.enum(['api', 'worker']),
  DSH_DURABLE_DATABASE_URL: z.string().min(1),
  DSH_DURABLE_PORT: z.coerce.number().int().min(0).max(65535).default(0),
  DSH_DURABLE_PRINCIPALS: z.string().default('{}'),
  DSH_DURABLE_BENCH_SLOTS: z.coerce.number().int().min(1).max(100),
  DSH_DURABLE_BENCH_SANDBOXES: z.string().min(1),
})
const mapping = z.record(z.string(), z.string().regex(/^[a-zA-Z0-9_-]+$/))

async function* modelTrace(owner: string, source: AsyncIterable<StreamChunk>): AsyncIterable<StreamChunk> {
  const start = performance.now()
  const startedAt = Date.now()
  let firstChunkMs: number | null = null
  let status = 'interrupted'
  try {
    for await (const chunk of source) {
      firstChunkMs ??= Math.round(performance.now() - start)
      if (chunk.type === 'finish') status = chunk.reason.kind
      yield chunk
    }
  } finally {
    process.stderr.write(`BENCH_MODEL ${JSON.stringify({ owner, startedAt, firstChunkMs, elapsedMs: Math.round(performance.now() - start), status })}\n`)
  }
}

export async function apply(ctx: Context): Promise<void> {
  const config = settings.parse(process.env)
  const pool = new Pool({
    connectionString: config.DSH_DURABLE_DATABASE_URL,
    max: config.DSH_DURABLE_ROLE === 'worker' ? config.DSH_DURABLE_BENCH_SLOTS + 12 : 16,
    connectionTimeoutMillis: 15000,
    statement_timeout: 15000,
  })
  const report = (error: unknown) => { ctx.logger.warn('Durable benchmark database error.', error) }
  pool.on('error', report)
  const trace = process.env.DSH_DURABLE_BENCH_TRACE === '1'
  const profileGuest = process.env.DSH_DURABLE_BENCH_PROFILE_GUEST === '1'
  const captureAllBash = process.env.DSH_DURABLE_BENCH_CAPTURE_ALL_BASH === '1'
  const database = new RunDatabase(pool, trace
    ? (timing) => { process.stderr.write(`BENCH_CLAIM ${JSON.stringify(timing)}\n`) }
    : undefined)
  let role: Awaited<ReturnType<typeof serve>> | RunWorker | undefined
  const stop = new AbortController()
  const start = (async () => {
    await database.initialize()
    if (stop.signal.aborted) return
    if (config.DSH_DURABLE_ROLE === 'api') {
      await pool.query(`
        CREATE TABLE dsh_bench_timing (id uuid PRIMARY KEY, submitted_at timestamptz, claimed_at timestamptz, settled_at timestamptz);
        CREATE FUNCTION dsh_bench_record_timing() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            IF TG_OP = 'INSERT' THEN
              INSERT INTO dsh_bench_timing (id, submitted_at) VALUES (NEW.id, clock_timestamp());
            ELSIF OLD.status = 'queued' AND NEW.status = 'running' THEN
              UPDATE dsh_bench_timing SET claimed_at=clock_timestamp() WHERE id=NEW.id;
            ELSIF OLD.status IS DISTINCT FROM NEW.status AND NEW.status IN ('done', 'failed', 'cancelled') THEN
              UPDATE dsh_bench_timing SET settled_at=clock_timestamp() WHERE id=NEW.id;
            END IF;
            RETURN NEW;
          END;
        $$;
        CREATE TRIGGER dsh_bench_run_timing AFTER INSERT OR UPDATE OF status ON dsh_durable_runs
          FOR EACH ROW EXECUTE FUNCTION dsh_bench_record_timing();`)
      const principals = z.record(z.string(), z.string().regex(/^[0-9a-f]{64}$/)).parse(JSON.parse(config.DSH_DURABLE_PRINCIPALS))
      role = await serve(database, config.DSH_DURABLE_PORT, principals, 100, report)
      process.stderr.write(`dsh-durable: Listening on 127.0.0.1:${role.port}\n`)
      return
    }
    const reconciliation = process.env.DSH_DURABLE_BENCH_RECONCILIATION_TOOL === '1'
      ? readFileSync(new URL('./reconcile_orders.py', import.meta.url), 'utf8')
      : undefined
    let owners: z.infer<typeof mapping> | undefined
    const sessions = new Map<SessionId, string>()
    if (trace) {
      ctx.on('llm/stream', (options, next) => {
        const owner = options.sessionId === undefined ? undefined : sessions.get(options.sessionId)
        return owner === undefined ? next() : modelTrace(owner, next())
      })
      ctx.on('session/disposed', (session) => { sessions.delete(session.id) })
    }
    role = new RunWorker(ctx, database, new PostgresPersistence(ctx, pool), {
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      reasoningEffort: ReasoningEffortId('off'),
      maxAttempts: 1,
      pollMs: 100,
      concurrency: config.DSH_DURABLE_BENCH_SLOTS,
      setup(agentCtx, run, agent) {
        owners ??= mapping.parse(JSON.parse(readFileSync(config.DSH_DURABLE_BENCH_SANDBOXES, 'utf8')))
        const id = owners[run.owner]
        if (id === undefined) throw new Error('Benchmark account has no provisioned sandbox')
        if (trace) sessions.set(agent.id, run.owner)
        const toolTrace = trace ? (timing: CubeToolTrace) => {
          process.stderr.write(`BENCH_TOOL ${JSON.stringify({ owner: run.owner, finishedAt: Date.now(), ...timing })}\n`)
        } : undefined
        const diagnostics = {
          captureSlowCommands: profileGuest,
          captureAllBashCommands: captureAllBash,
          measureGuest: profileGuest,
        }
        if (reconciliation === undefined) attachCubeTools(agentCtx, id, toolTrace, diagnostics)
        else attachReconciliationTool(agentCtx, id, reconciliation, toolTrace, diagnostics)
      },
    })
    process.stderr.write('dsh-durable benchmark: worker ready\n')
  })()
  ctx.effect(() => async () => {
    stop.abort()
    await Promise.allSettled([start])
    try {
      await role?.close()
    } finally {
      await pool.end()
    }
  }, 'durable file benchmark')
  await start
}
