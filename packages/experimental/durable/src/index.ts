/** Durable recap execution through a DSH profile. @module */
import type { Context } from '@deepseek-ai/cordis'
import schema from '@deepseek-ai/schemastery'
import { Pool } from 'pg'
import type {} from '@deepseek-ai/dsh-agent-loop'
import { RunDatabase } from './database.ts'
import { serve } from './http.ts'
import { PostgresPersistence } from './persistence.ts'
import { RunWorker } from './worker.ts'

/** Loader name for the durable execution composition. */
export const name = 'durable'

/** Services used to create isolated agents and persist their Session events. */
export const inject = ['agentLoop', 'agents', 'sessions', 'tools']

/** Database, worker, and loopback API settings. Principals map owner IDs to SHA-256 credential digests. */
export const Config = schema.object({
  databaseUrl: schema.string().required(),
  role: schema.union([schema.const('api'), schema.const('worker')]).required(),
  port: schema.natural().max(65535).default(8788),
  principals: schema.dict(schema.string()).default({}),
  provider: schema.string().default('deepseek-official'),
  model: schema.string().default('deepseek-flash'),
  maxAttempts: schema.natural().min(1).max(10).default(3),
  pollMs: schema.natural().min(20).max(5000).default(100),
  statementTimeoutMs: schema.natural().min(1000).max(300000).default(30000),
})

/** Start the API or an execution worker and own its shutdown.
 * @param ctx - profile context that supplies the DSH agent factory and Session store.
 * @param config - database, role, credentials, and execution limits.
 * @returns resolves once the database and selected role are ready.
 */
export async function apply(ctx: Context, config: ReturnType<typeof Config>): Promise<void> {
  const values = Object.values(config.principals)
  if (config.role === 'api' && (values.length === 0 || new Set(values).size !== values.length
    || values.some(value => !/^[0-9a-f]{64}$/.test(value)))) {
    throw new Error('Durable API requires unique SHA-256 credentials in principals')
  }
  const pool = new Pool({
    connectionString: config.databaseUrl,
    connectionTimeoutMillis: config.statementTimeoutMs,
    statement_timeout: config.statementTimeoutMs,
  })
  const report = (error: unknown) => { ctx.logger.warn('Durable PostgreSQL operation failed.', error) }
  pool.on('error', report)
  const database = new RunDatabase(pool)
  let role: Awaited<ReturnType<typeof serve>> | RunWorker | undefined
  const stopping = new AbortController()
  const start = (async () => {
    await database.initialize()
    if (stopping.signal.aborted) return
    if (config.role === 'api') {
      role = await serve(database, config.port, config.principals, config.pollMs, report)
      process.stderr.write(`dsh-durable: Listening on 127.0.0.1:${role.port}\n`)
    } else {
      role = new RunWorker(ctx, database, new PostgresPersistence(ctx, pool), config)
    }
  })()
  ctx.effect(() => async () => {
    stopping.abort()
    await Promise.allSettled([start])
    try {
      await role?.close()
    } finally {
      await pool.end()
    }
  }, 'durable execution')
  await start
}
