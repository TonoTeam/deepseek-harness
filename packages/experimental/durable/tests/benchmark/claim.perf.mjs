/** Diagnose 100 simultaneous claims with a local streaming DeepSeek fixture and real DSH/PG paths. */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Pool } from 'pg'

const url = process.env.DSH_DURABLE_TEST_DATABASE_URL
assert(url, 'Set DSH_DURABLE_TEST_DATABASE_URL to an isolated database')
const db = new Pool({ connectionString: url })
const users = 100
const home = await mkdtemp(join(tmpdir(), 'dsh-claim-bench-'))
const schema = `dsh_claim_${randomUUID().replaceAll('-', '').slice(0, 16)}`
const profiles = []
const slots = new Map(Array.from({ length: users }, (_, i) => [`bench-${i + 1}`, randomUUID()]))
const claimed = []
const begun = []
const followers = []
const start = performance.now()
let release
const allStreaming = new Promise(resolve => { release = resolve })

function send(response, frame) {
  response.write(`event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`)
}

const mock = createServer(async (request, response) => {
  for await (const _chunk of request) { /* Drain the model request before sending frames. */ }
  begun.push(performance.now() - start)
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  send(response, { type: 'message_start', message: { id: 'fixture', usage: { input_tokens: 1000, output_tokens: 0 } } })
  send(response, { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
  const chunk = () => { send(response, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'x' } }) }
  chunk()
  if (begun.length === users) release()
  const interval = setInterval(chunk, 25)
  response.on('close', () => { clearInterval(interval) })
  await allStreaming
  clearInterval(interval)
  if (response.destroyed) return
  send(response, { type: 'content_block_stop', index: 0 })
  send(response, { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 20 } })
  send(response, { type: 'message_stop' })
  response.end()
})

function newProfile(role, modelPort, databaseUrl) {
  let output = ''
  const child = spawn(process.execPath, ['--import', 'tsx/esm', 'apps/cli/src/bin.ts', '--profile', 'sdk-minimal',
    '--patch', 'packages/experimental/durable/tests/benchmark/profile.overlay.yml'], {
    env: {
      ...process.env,
      DSH_HOME: home,
      DEEPSEEK_BASE_URL: `http://127.0.0.1:${modelPort}`,
      DEEPSEEK_API_KEY: 'local-claim-fixture',
      DSH_DURABLE_ROLE: role,
      DSH_DURABLE_PORT: '0',
      DSH_DURABLE_DATABASE_URL: databaseUrl.toString(),
      DSH_DURABLE_PRINCIPALS: JSON.stringify(Object.fromEntries([...slots].map(([owner, key]) => [owner, createHash('sha256').update(key).digest('hex')]))),
      DSH_DURABLE_BENCH_SLOTS: String(users),
      DSH_DURABLE_BENCH_SANDBOXES: join(home, 'fixture.json'),
      DSH_DURABLE_BENCH_TRACE: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const collect = buffer => { output += buffer.toString() }
  child.stderr.on('data', collect)
  child.stdout.on('data', collect)
  const stopped = once(child, 'exit')
  const profile = {
    output: () => output,
    async close() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await stopped
    },
  }
  profiles.push(profile)
  return profile
}

async function waitFor(predicate) {
  const deadline = performance.now() + 90_000
  while (performance.now() < deadline) {
    const value = await predicate()
    if (value) return value
    await delay(50)
  }
  const outputs = profiles.map(profile => profile.output().split('\n').filter(line => !line.startsWith('BENCH_CLAIM')).slice(-24).join('\n'))
  throw new Error(`Claim benchmark timed out. ${begun.length} streams started.\n${outputs.join('\n')}`)
}

const quantile = (values, p) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * p) - 1]

try {
  await db.query(`CREATE SCHEMA ${schema}`)
  await writeFile(join(home, 'fixture.json'), JSON.stringify(Object.fromEntries([...slots.keys()].map(owner => [owner, 'placeholder']))))
  mock.listen(0, '127.0.0.1')
  await once(mock, 'listening')
  const databaseUrl = new URL(url)
  databaseUrl.searchParams.set('options', `-c search_path=${schema}`)
  const api = newProfile('api', mock.address().port, databaseUrl)
  const port = await waitFor(() => /Listening on 127\.0\.0\.1:(\d+)/.exec(api.output())?.[1])
  const worker = newProfile('worker', mock.address().port, databaseUrl)
  await waitFor(() => worker.output().includes('dsh-durable benchmark: worker ready'))
  const submitted = performance.now() - start
  const receipts = await Promise.all([...slots].map(async ([owner, token]) => {
    const response = await fetch(`http://127.0.0.1:${port}/v1/runs`, {
      method: 'POST',
      signal: AbortSignal.timeout(20000),
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ workspace: 'claim-fixture', session: 'case', key: '0', prompt: `Fixture ${owner}` }),
    })
    assert.equal(response.status, 202)
    const { id } = await response.json()
    const ack = performance.now() - start - submitted
    const follow = fetch(`http://127.0.0.1:${port}/v1/runs/${id}/events`, {
      headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(90000),
    }).then(async stream => {
      assert.equal(stream.status, 200)
      assert.match(await stream.text(), /event: result/)
    })
    followers.push(follow)
    void follow.catch(() => {})
    return ack
  }))
  await waitFor(async () => {
    const row = (await db.query(`SELECT count(*) FILTER (WHERE status='done')::int AS done FROM ${schema}.dsh_durable_runs`)).rows[0]
    return row.done === users
  })
  await Promise.all(followers)
  const { rows } = await db.query(`SELECT 1000*extract(epoch from (claimed_at-submitted_at))::float8 AS dispatch FROM ${schema}.dsh_bench_timing`)
  for (const line of worker.output().split('\n')) {
    if (line.startsWith('BENCH_CLAIM ')) claimed.push(JSON.parse(line.slice('BENCH_CLAIM '.length)))
  }
  assert.equal(claimed.length, users)
  assert.equal(begun.length, users)
  console.log(JSON.stringify({
    users, dispatchP50Ms: quantile(rows.map(row => row.dispatch), .5), dispatchP95Ms: quantile(rows.map(row => row.dispatch), .95),
    ackP95Ms: quantile(receipts, .95), lastModelStartMs: Math.round(Math.max(...begun) - submitted),
    phaseP95: Object.fromEntries(['totalMs', 'connectionMs', 'selectionMs', 'advisoryMs', 'updateMs', 'poolWaiting', 'misses'].map(name => [name, quantile(claimed.map(sample => sample[name]), .95)])),
    samples: claimed,
  }))
} finally {
  release()
  await Promise.all(profiles.map(profile => profile.close()))
  if (mock.listening) {
    const closed = once(mock, 'close')
    mock.close()
    mock.closeAllConnections()
    await closed
  }
  try {
    await db.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
  } finally {
    await db.end()
    await rm(home, { force: true, recursive: true })
  }
}
