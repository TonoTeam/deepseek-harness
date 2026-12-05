/** Multi-process DSH profile verification against a disposable PostgreSQL schema. */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { Pool } from 'pg'

const base = process.env.DSH_DURABLE_TEST_DATABASE_URL
assert(base, 'Set DSH_DURABLE_TEST_DATABASE_URL to a disposable PostgreSQL database')
const root = fileURLToPath(new URL('../../../..', import.meta.url))
const home = await mkdtemp(join(tmpdir(), 'dsh-durable-'))
const schema = `durable_test_${randomBytes(10).toString('hex')}`
const digest = key => createHash('sha256').update(key).digest('hex')
const key = randomBytes(24).toString('hex')
const secondKey = randomBytes(24).toString('hex')
const workers = []
const pool = new Pool({ connectionString: base })
const url = new URL(base)
url.searchParams.set('options', `-c search_path=${schema}`)
const database = new Pool({ connectionString: url.toString() })
const calls = new Map()
const timings = {}
const summaryText = '决定由小陈在周五前完成固件验证。'
const mock = createServer(async (request, response) => {
  try {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = Buffer.concat(chunks).toString()
    const marker = ['stream-crash', 'result-crash', 'cancel-in-flight'].find(value => body.includes(value)) ?? 'ordinary'
    const count = (calls.get(marker) ?? 0) + 1
    calls.set(marker, count)
    assert.doesNotMatch(body, /"tools"\s*:\s*\[\s*\{/)
    const frame = event => { response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`) }
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    frame({ type: 'message_start', message: { id: 'mock', usage: { input_tokens: 22, output_tokens: 0 } } })
    frame({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
    frame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: summaryText } })
    if (marker === 'cancel-in-flight' || (marker === 'stream-crash' && count === 1)) return
    frame({ type: 'content_block_stop', index: 0 })
    frame({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 10 } })
    frame({ type: 'message_stop' })
    response.end()
  } catch (error) {
    response.destroy(error)
  }
})

async function until(description, observe) {
  const deadline = Date.now() + 40_000
  while (Date.now() < deadline) {
    const value = await observe()
    if (value) return value
    await delay(40)
  }
  assert.fail(`Timed out waiting for ${description}\n${workers.map(worker => worker.output()).join('\n')}`)
}

function launch(role, modelBase) {
  const child = spawn(process.execPath, ['--import', 'tsx/esm', 'apps/cli/src/bin.ts', '--profile', 'sdk-minimal',
    '--patch', 'packages/experimental/durable/tests/recap.overlay.yml'], {
    cwd: root,
    env: {
      ...process.env,
      DEEPSEEK_API_KEY: 'local-model-fixture',
      DEEPSEEK_BASE_URL: modelBase,
      DSH_HOME: home,
      DSH_DURABLE_ROLE: role,
      DSH_DURABLE_PORT: '0',
      DSH_DURABLE_DATABASE_URL: url.toString(),
      DSH_DURABLE_PRINCIPALS: JSON.stringify({ recap: digest(key), another: digest(secondKey) }),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  const collect = chunk => { output = (output + chunk.toString()).slice(-12000) }
  child.stdout.on('data', collect)
  child.stderr.on('data', collect)
  const stopped = once(child, 'exit')
  const worker = {
    output: () => output,
    async kill() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      return stopped
    },
  }
  workers.push(worker)
  return worker
}

async function assertKilled(worker) {
  assert.deepEqual(await worker.kill(), [null, 'SIGKILL'])
}

let origin = ''
async function newApi(modelBase) {
  const api = launch('api', modelBase)
  const port = await until('API address', () => /Listening on 127\.0\.0\.1:(\d+)/.exec(api.output())?.[1])
  origin = `http://127.0.0.1:${port}/v1/runs`
  return api
}

async function http(path = '', options = {}, credential = key) {
  return fetch(origin + path, {
    ...options,
    signal: AbortSignal.timeout(10_000),
    headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json', ...options.headers },
  })
}

async function submit(requestKey, prompt = requestKey, credential = key) {
  const response = await http('', {
    method: 'POST', body: JSON.stringify({ workspace: 'meeting-tests', session: 'team-weekly', key: requestKey, prompt }),
  }, credential)
  return { code: response.status, run: await response.json() }
}

async function settled(id, state = 'done', credential = key) {
  return until(`run ${id} to be ${state}`, async () => {
    const observed = await (await http(`/${id}`, {}, credential)).json()
    if (['done', 'failed', 'cancelled'].includes(observed.status)) {
      assert.equal(observed.status, state, JSON.stringify(observed))
      return observed
    }
  })
}

async function observeDraft(id) {
  const response = await http(`/${id}/events`)
  assert.equal(response.status, 200)
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let observed = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      assert.equal(done, false)
      observed += decoder.decode(value, { stream: true })
      if (observed.includes('event: draft') && observed.includes(summaryText)) return
    }
  } finally {
    await reader.cancel()
  }
}

try {
  await pool.query(`CREATE SCHEMA ${schema}`)
  mock.listen(0, '127.0.0.1')
  await once(mock, 'listening')
  const modelBase = `http://127.0.0.1:${mock.address().port}`

  const api = await newApi(modelBase)
  const { code, run: queued } = await submit('window-01')
  assert.equal(code, 202)
  assert.equal(queued.status, 'queued')
  assert.equal((await submit('window-01')).run.id, queued.id)
  assert.equal((await submit('window-01', 'different')).code, 409)
  assert.equal((await submit('invalid-text', 'text\0')).code, 400)
  assert.equal((await http(`/${queued.id}`, {}, secondKey)).status, 404)
  const another = (await submit('window-01', 'another tenant', secondKey)).run
  assert.notEqual(another.id, queued.id)
  assert.equal((await http(`/${another.id}/events`)).status, 404)
  assert.equal((await http(`/${another.id}/cancel`, { method: 'POST' })).status, 404)
  assert.equal((await http(`/${queued.id}`, {}, 'invalid')).status, 401)
  const pending = (await submit('cancel-before-claim')).run
  assert.equal((await (await http(`/${pending.id}/cancel`, { method: 'POST' })).json()).status, 'cancelled')
  await assertKilled(api)
  await newApi(modelBase)
  const receiptPath = '/receipt?workspace=meeting-tests&session=team-weekly&key=window-01'
  const recoveredReceipt = await (await http(receiptPath)).json()
  assert.equal(recoveredReceipt.id, queued.id)
  assert.equal(recoveredReceipt.inputSha256, digest('window-01'))
  assert.equal((await (await http(receiptPath, {}, secondKey)).json()).id, another.id)
  assert.equal((await submit('window-01')).run.id, queued.id)

  const workerA = launch('worker', modelBase)
  assert.equal((await settled(queued.id)).result, summaryText)
  assert.equal((await settled(another.id, 'done', secondKey)).result, summaryText)
  assert.equal(calls.get('ordinary'), 2)
  console.log('PASS committed admission survives API loss, request conflict, queue cancellation, and tenant scope')

  const { run: mid } = await submit('stream-crash')
  await observeDraft(mid.id)
  const started = performance.now()
  await assertKilled(workerA)
  const workerB = launch('worker', modelBase)
  const retried = await settled(mid.id)
  timings.streamRecoveryMs = Math.round(performance.now() - started)
  assert.equal(retried.attempt, 2)
  assert.equal(retried.result, summaryText)
  assert.equal((await submit('stream-crash')).run.id, mid.id)
  assert.equal(calls.get('stream-crash'), 2)
  console.log('PASS cross-worker recovery after a streamed draft with the same Run ID')

  const gate = await database.connect()
  const lockId = randomBytes(4).readInt32BE()
  try {
    await gate.query('SELECT pg_advisory_lock($1, 41)', [lockId])
    await database.query(`
      CREATE FUNCTION hold_settlement() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN PERFORM pg_advisory_xact_lock(${lockId}, 41); RETURN NEW; END;
      $$;
      CREATE TRIGGER wait_for_test BEFORE UPDATE ON dsh_durable_runs FOR EACH ROW
        WHEN (NEW.status='done' AND NEW.key='result-crash') EXECUTE FUNCTION hold_settlement()`)
    const { run: committed } = await submit('result-crash')
    const blockedWriter = await until('durable turn and blocked Run settlement', async () => {
      const { rows } = await database.query(`SELECT pid FROM pg_locks WHERE locktype='advisory'
        AND classid=$1::integer::bit(32)::bigint::oid AND objid=41 AND objsubid=2 AND NOT granted`, [lockId])
      return rows[0]?.pid
    })
    const before = await database.query(`SELECT event FROM dsh_durable_events
      WHERE session=$1 AND event::json->>'type'='turn/end'`, [`durable-${committed.id}-1`])
    assert.equal(before.rowCount, 1)
    assert.equal(JSON.parse(before.rows[0].event).data.reason.kind, 'completed')
    const lost = performance.now()
    await assertKilled(workerB)
    // Force a rollback before releasing the advisory lock. PostgreSQL can still
    // finish an already-dispatched statement after its client process exits.
    await database.query('SELECT pg_terminate_backend($1, 5000)', [blockedWriter])
    const afterKill = await (await http(`/${committed.id}`)).json()
    assert.equal(afterKill.status, 'running')
    await gate.query('SELECT pg_advisory_unlock($1, 41)', [lockId])
    launch('worker', modelBase)
    launch('worker', modelBase)
    const recovered = await settled(committed.id)
    timings.settlementRecoveryMs = Math.round(performance.now() - lost)
    assert.equal(recovered.attempt, 1)
    assert.equal(recovered.result, summaryText)
    assert.equal(calls.get('result-crash'), 1)
    const stream = await (await http(`/${committed.id}/events`)).text()
    const cursor = /id: (1:\d+)\nevent: session\ndata: .*assistant\/message/.exec(stream)?.[1]
    assert(cursor)
    const suffix = await (await http(`/${committed.id}/events`, { headers: { 'last-event-id': cursor } })).text()
    assert.doesNotMatch(suffix, /assistant\/message/)
    assert.match(suffix, /event: result/)
    console.log('PASS committed Turn survives worker loss, replays its result, and resumes an SSE cursor')
  } finally {
    gate.release(true)
  }

  const { run: cancelled } = await submit('cancel-in-flight')
  await observeDraft(cancelled.id)
  assert.equal((await http(`/${cancelled.id}/cancel`, { method: 'POST' })).status, 200)
  assert.equal((await settled(cancelled.id, 'cancelled')).result, null)
  assert.equal(calls.get('cancel-in-flight'), 1)
  assert.equal((await settled(pending.id, 'cancelled')).attempt, 0)
  console.log('PASS in-flight cancellation terminates the model attempt')
  console.log(JSON.stringify({ calls: Object.fromEntries(calls), timings }))
} finally {
  await Promise.allSettled(workers.map(worker => worker.kill()))
  if (mock.listening) {
    mock.close()
    mock.closeAllConnections()
    await once(mock, 'close')
  }
  await database.end()
  try {
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
  } finally {
    await pool.end()
    await rm(home, { force: true, recursive: true })
  }
}
