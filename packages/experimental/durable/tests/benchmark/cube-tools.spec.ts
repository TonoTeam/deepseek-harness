/** Connect stream termination and timing for the Cube benchmark tools. */
import { describe, expect, test } from 'vitest'
import { runCubeCommand, type CubeToolTrace } from './cube-tools.ts'

function frame(flags: number, body: object): Buffer {
  const payload = Buffer.from(JSON.stringify(body))
  const header = Buffer.alloc(5)
  header[0] = flags
  header.writeUInt32BE(payload.length, 1)
  return Buffer.concat([header, payload])
}

const request = () => ({ sandbox: 'fixture', script: 'echo fixture', signal: new AbortController().signal, tool: 'bash' as const })

function openStream(data: Buffer, cancel: () => void = () => {}): ReadableStream<Uint8Array> {
  // A terminal Connect message completes the procedure even when the HTTP body stays open.
  return new ReadableStream({
    start(controller) { controller.enqueue(data) },
    pull(controller) { controller.error(new Error('Read past the terminal Connect envelope')) },
    cancel,
  }, { highWaterMark: 0 })
}

function timedProcess(body: RequestInit['body']) {
  if (!Buffer.isBuffer(body)) throw new TypeError('Expected a Connect request body')
  return (JSON.parse(body.subarray(5).toString()) as { process: { cmd: string; args: string[]; envs: Record<string, string> } }).process
}

function stderrFrame(value: string): Buffer {
  return frame(0, { event: { data: { stderr: Buffer.from(value).toString('base64') } } })
}

describe('Cube benchmark command', () => {
  test('returns on Connect completion without waiting for HTTP EOF', async () => {
    const traces: CubeToolTrace[] = []
    let cancelled = false
    const response = openStream(Buffer.concat([
      frame(0, { event: { data: { stdout: Buffer.from('fixture output').toString('base64') } } }),
      frame(0, { event: { end: { exitCode: 0 } } }),
      frame(2, {}),
    ]), () => { cancelled = true })
    await expect(runCubeCommand(request(), (trace) => { traces.push(trace) }, async () => new Response(response))).resolves.toBe('fixture output')
    expect(cancelled).toBe(true)
    expect(traces).toMatchObject([{ tool: 'bash', phase: 'connect-end', status: 'ok', exitCode: 0 }])
    expect(traces[0]?.processExitMs).toBeTypeOf('number')
  })

  test('records a failed command exit without reporting command text or output', async () => {
    const traces: CubeToolTrace[] = []
    const response = openStream(Buffer.concat([
      frame(0, { event: { data: { stderr: Buffer.from('fixture error').toString('base64') } } }),
      frame(0, { event: { end: { exitCode: 124 } } }),
      frame(2, {}),
    ]))
    await expect(runCubeCommand(request(), (trace) => { traces.push(trace) }, async () => new Response(response)))
      .rejects.toMatchObject({ code: 'BENCH_SANDBOX_COMMAND' })
    expect(traces).toMatchObject([{ tool: 'bash', phase: 'connect-end', status: 'error', exitCode: 124 }])
    expect(Object.keys(traces[0] ?? {}).sort()).toEqual([
      'elapsedMs', 'exitCode', 'firstFrameMs', 'headersMs', 'phase', 'processExitMs', 'status', 'tool',
    ])
  })

  test('rejects a terminal Connect error after a successful process exit', async () => {
    const response = openStream(Buffer.concat([
      frame(0, { event: { end: { exitCode: 0 } } }),
      frame(2, { error: { message: 'fixture stream error' } }),
    ]))
    await expect(runCubeCommand(request(), undefined, async () => new Response(response)))
      .rejects.toMatchObject({ code: 'BENCH_SANDBOX_STREAM' })
  })

  test('captures the guest timeout and exact synthetic command without leaking the split timing marker', async () => {
    const traces: CubeToolTrace[] = []
    const args = request()
    const result = runCubeCommand(args, (event) => { traces.push(event) }, async (_input, init) => {
      const process = timedProcess(init?.body)
      expect(process.cmd).toBe('bash')
      expect(process.args[1]).toContain('time timeout 60s bash -lc "$2"')
      expect(process.args[4]).toBe(args.script)
      expect(process.envs).toEqual({ LC_NUMERIC: 'C' })
      const marker = process.args[3]
      if (marker === undefined) throw new Error('Missing guest timing marker')
      return new Response(openStream(Buffer.concat([
        stderrFrame(`fixture error\n${marker.slice(0, 8)}`),
        stderrFrame(`${marker.slice(8)} 60.123 59.`),
        stderrFrame('998 0.012\n'),
        frame(0, { event: { end: { exitCode: 124 } } }),
        frame(2, {}),
      ])))
    }, { measureGuest: true, captureSlowCommands: true })
    await expect(result).rejects.toMatchObject({
      code: 'BENCH_SANDBOX_COMMAND',
      message: 'Sandbox command exited with 124\nfixture error',
    })
    expect(traces).toMatchObject([{
      exitCode: 124, guestWallMs: 60123, guestUserMs: 59998, guestSystemMs: 12, command: args.script,
    }])
  })

  test('records guest time without a command body for a quick successful Bash call', async () => {
    const traces: CubeToolTrace[] = []
    await expect(runCubeCommand(request(), (event) => { traces.push(event) }, async (_input, init) => {
      const { args } = timedProcess(init?.body)
      return new Response(openStream(Buffer.concat([
        stderrFrame(`fixture output\n${args[3]} 0.110 0.078 0.009\n`),
        frame(0, { event: { end: { exitCode: 0 } } }),
        frame(2, {}),
      ])))
    }, { measureGuest: true, captureSlowCommands: true })).resolves.toBe('fixture output')
    expect(traces).toMatchObject([{ status: 'ok', guestWallMs: 110, guestUserMs: 78, guestSystemMs: 9 }])
    expect(traces[0]).not.toHaveProperty('command')
  })

  test('captures quick Bash commands only when explicitly requested and leaves file tool bodies private', async () => {
    const traces: CubeToolTrace[] = []
    const response = async () => new Response(openStream(Buffer.concat([
      frame(0, { event: { end: { exitCode: 0 } } }),
      frame(2, {}),
    ])))
    for (const tool of ['bash', 'write'] as const) {
      await runCubeCommand(
        { ...request(), tool }, (event) => { traces.push(event) }, response, { captureAllBashCommands: true },
      )
    }
    expect(traces[0]).toMatchObject({ tool: 'bash', command: request().script })
    expect(traces[1]).not.toHaveProperty('command')
  })
})
