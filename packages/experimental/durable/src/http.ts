/** Loopback Run API. Bearer credentials resolve owners before any Run access. @module */
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { z } from 'zod'
import type { Run, RunDatabase } from './database.ts'

const postgresText = (max: number) => z.string().min(1).max(max)
  .refine(value => value.isWellFormed() && !value.includes('\0'))
const addressSchema = z.strictObject({
  workspace: postgresText(200),
  session: postgresText(200),
  key: postgresText(200),
})
const inputSchema = addressSchema.extend({ prompt: postgresText(128_000) })
const route = /^\/v1\/runs\/([0-9a-f-]{36})(?:\/(events|cancel))?$/
const terminal = (run: Run) => run.status === 'done' || run.status === 'failed' || run.status === 'cancelled'

function summary(run: Run) {
  return { id: run.id, inputSha256: run.digest, status: run.status, attempt: run.attempt, result: run.result, error: run.error }
}

function json(response: ServerResponse, code: number, value: object): ServerResponse {
  return response.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(value))
}

async function input(request: IncomingMessage) {
  const parts: Buffer[] = []
  let bytes = 0
  for await (const part of request.iterator({ destroyOnReturn: false })) {
    const chunk = Buffer.isBuffer(part) ? part : Buffer.from(String(part))
    bytes += chunk.length
    if (bytes > 600_000) return undefined
    parts.push(chunk)
  }
  const raw: unknown = JSON.parse(Buffer.concat(parts).toString('utf8'))
  return inputSchema.safeParse(raw).data
}

async function feed(database: RunDatabase, owner: string, first: Run, request: IncomingMessage,
  response: ServerResponse, url: URL, pollMs: number): Promise<void> {
  const cursor = request.headers['last-event-id'] ?? url.searchParams.get('after') ?? '0:-1'
  const parsed = typeof cursor === 'string' ? /^(\d{1,8}):(-1|\d{1,8})$/.exec(cursor) : null
  if (parsed === null) {
    json(response, 400, { code: 'DURABLE_INVALID_CURSOR' })
    return
  }
  let attempt = Number(parsed[1])
  let seq = Number(parsed[2])
  let draft = ''
  const stopped = new AbortController()
  response.once('close', () => { stopped.abort() })
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' })
  response.flushHeaders()
  async function frame(event: string, data: object, id?: string) {
    const prefix = id === undefined ? '' : `id: ${id}\n`
    if (!response.write(`${prefix}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)) {
      await once(response, 'drain', { signal: stopped.signal })
    }
  }
  let run = first
  try {
    while (!stopped.signal.aborted) {
      if (run.attempt !== attempt) {
        attempt = run.attempt
        seq = -1
        draft = ''
        await frame('attempt', { attempt }, `${attempt}:-1`)
      }
      const events = await database.events(run, seq + 1)
      for (const event of events) {
        seq = event.seq
        if (event.type === 'assistant/message' || event.type === 'turn/start' || event.type === 'turn/end') {
          await frame('session', { attempt, event }, `${attempt}:${seq}`)
        }
      }
      if (events.length === 100) continue
      if (terminal(run)) {
        await frame('result', summary(run))
        return
      }
      if (run.draft !== draft) {
        draft = run.draft
        await frame('draft', { attempt, text: draft })
      }
      await delay(pollMs, undefined, { signal: stopped.signal })
      const next = await database.get(owner, run.id)
      if (next === undefined) return
      run = next
    }
  } catch (error) {
    if (!stopped.signal.aborted) throw error
  } finally {
    response.end()
  }
}

/**
 * Bind the authenticated Run API to loopback.
 * @param database - Run storage shared with workers.
 * @param port - requested TCP port or zero for an OS-assigned port.
 * @param principals - owner IDs and their bearer credential digests.
 * @param pollMs - interval between SSE reads.
 * @param report - owner of unexpected request failures.
 * @returns the active port and an awaited shutdown operation.
 */
export async function serve(database: RunDatabase, port: number, principals: Readonly<Record<string, string>>, pollMs: number,
  report: (error: unknown) => void): Promise<{ port: number; close(): Promise<void> }> {
  const owners = new Map(Object.entries(principals).map(([owner, token]) => [token, owner]))
  const server = createServer((request, response) => {
    void dispatch(request, response).catch((error: unknown) => {
      if (error instanceof HarnessError && error.code === 'DURABLE_INPUT_CONFLICT') {
        json(response, 409, { code: error.code })
        return
      }
      if (!response.headersSent) json(response, 503, { code: 'DURABLE_UNAVAILABLE' })
      else response.end()
      report(error)
    })
  })
  async function dispatch(request: IncomingMessage, response: ServerResponse) {
    const url = new URL(request.url ?? '/', 'http://localhost')
    const token = request.headers.authorization?.match(/^Bearer (\S+)$/)?.[1]
    const owner = token === undefined ? undefined : owners.get(createHash('sha256').update(token).digest('hex'))
    if (owner === undefined) return json(response, 401, { code: 'DURABLE_UNAUTHORIZED' })
    if (request.method === 'POST' && url.pathname === '/v1/runs') {
      const body = await input(request).catch((error: unknown) => {
        if (error instanceof SyntaxError) return undefined
        throw error
      })
      if (body === undefined) return json(response, 400, { code: 'DURABLE_INVALID_INPUT' })
      return json(response, 202, summary(await database.submit(owner, body)))
    }
    if (request.method === 'GET' && url.pathname === '/v1/runs/receipt') {
      const address = addressSchema.safeParse(Object.fromEntries(url.searchParams)).data
      if (address === undefined) return json(response, 400, { code: 'DURABLE_INVALID_INPUT' })
      const run = await database.receipt(owner, address)
      if (run === undefined) return json(response, 404, { code: 'DURABLE_NOT_FOUND' })
      return json(response, 200, summary(run))
    }
    const match = route.exec(url.pathname)
    const id = match?.[1]
    if (id === undefined || !z.uuid().safeParse(id).success) return json(response, 404, { code: 'DURABLE_NOT_FOUND' })
    const operation = match?.[2]
    const run = request.method === 'POST' && operation === 'cancel' ? await database.cancel(owner, id) : await database.get(owner, id)
    if (run === undefined) return json(response, 404, { code: 'DURABLE_NOT_FOUND' })
    if (request.method === 'GET' && operation === 'events') return feed(database, owner, run, request, response, url, pollMs)
    if ((request.method === 'GET' && operation === undefined) || (request.method === 'POST' && operation === 'cancel')) {
      return json(response, 200, summary(run))
    }
    return json(response, 405, { code: 'DURABLE_METHOD_NOT_ALLOWED' })
  }
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('Durable server has no TCP address')
  return {
    port: address.port,
    async close() {
      const closed = new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error === undefined) resolve()
          else reject(error)
        })
      })
      server.closeAllConnections()
      await closed
    },
  }
}
