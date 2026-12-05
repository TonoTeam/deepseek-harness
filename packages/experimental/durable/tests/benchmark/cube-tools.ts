/** File and shell tools for the benchmark's provisioned CubeSandbox only. */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'

const credentials = `Basic ${Buffer.from('user:').toString('base64')}`
const wire = z.object({
  error: z.unknown().optional(),
  event: z.object({
    data: z.object({ stdout: z.string().optional(), stderr: z.string().optional() }).optional(),
    end: z.object({ exitCode: z.number().int().optional() }).optional(),
  }).optional(),
})

/** Timing and exit status for one benchmark tool call. */
export interface CubeToolTrace {
  readonly tool: 'bash' | 'read' | 'write'
  readonly elapsedMs: number
  readonly headersMs: number | null
  readonly firstFrameMs: number | null
  readonly processExitMs: number | null
  readonly phase: 'request' | 'stream' | 'connect-end' | 'eof'
  readonly exitCode: number | null
  readonly status: 'ok' | 'error' | 'cancelled' | 'timeout'
  readonly guestWallMs?: number | null
  readonly guestUserMs?: number | null
  readonly guestSystemMs?: number | null
  readonly command?: string
  readonly commandTruncated?: true
}

/** Diagnostics scoped to synthetic benchmark commands. */
export interface CubeToolDiagnostics {
  readonly captureAllBashCommands?: boolean
  readonly captureSlowCommands?: boolean
  readonly measureGuest?: boolean
}

interface CubeCommand {
  readonly sandbox: string
  readonly script: string
  readonly signal: AbortSignal
  readonly tool: CubeToolTrace['tool']
}

class GuestTiming {
  readonly marker = `DSH_GUEST_TIME_${randomUUID()}`
  private readonly prefix = Buffer.from(`\n${this.marker} `)
  private pending = Buffer.alloc(0)
  private measured: number[] = []

  process(script: string) {
    return {
      cmd: 'bash',
      args: ['-c', 'TIMEFORMAT=$\'\\n\'"$1 %3R %3U %3S"\ntime timeout 60s bash -lc "$2"', 'dsh-benchmark-time', this.marker, script],
      cwd: '/workspace',
      envs: { LC_NUMERIC: 'C' },
    }
  }

  accept(stderr: Buffer): Buffer {
    if (stderr.length === 0) return stderr
    const data = Buffer.concat([this.pending, stderr])
    const start = data.indexOf(this.prefix)
    if (start === -1) {
      const lineStart = data.lastIndexOf(10)
      const lastLine = lineStart === -1 ? Buffer.alloc(0) : data.subarray(lineStart)
      if (lastLine.length > 0 && lastLine.length < this.prefix.length && this.prefix.subarray(0, lastLine.length).equals(lastLine)) {
        this.pending = lastLine
        return data.subarray(0, lineStart)
      }
      this.pending = Buffer.alloc(0)
      return data
    }
    const valueStart = start + this.prefix.length
    const end = data.indexOf(10, valueStart)
    if (end === -1 && data.length - valueStart <= 64) {
      this.pending = data.subarray(start)
      return data.subarray(0, start)
    }
    const match = end === -1 ? null : /^([0-9]+\.[0-9]+) ([0-9]+\.[0-9]+) ([0-9]+\.[0-9]+)$/.exec(data.toString('ascii', valueStart, end))
    if (match !== null) this.measured = match.slice(1).map(value => Math.round(Number(value) * 1000))
    this.pending = Buffer.alloc(0)
    return end === -1 ? data.subarray(0, start) : Buffer.concat([data.subarray(0, start), data.subarray(end + 1)])
  }

  tail() {
    return this.pending
  }

  timings() {
    return {
      guestWallMs: this.measured[0] ?? null,
      guestUserMs: this.measured[1] ?? null,
      guestSystemMs: this.measured[2] ?? null,
    }
  }
}

const SLOW_COMMAND_MS = 1000
const MAX_TRACE_COMMAND_BYTES = 64 * 1024

/**
 * Execute one Cube benchmark command through the Connect process endpoint.
 * @param request - sandbox, command, tool kind, and cancellation signal.
 * @param trace - optional observer for timing and terminal status.
 * @param send - HTTP transport used by a controlled stream test.
 * @param diagnostics - timings and slow command capture for synthetic benchmarks.
 * @returns the bounded command output for a successful process.
 */
export async function runCubeCommand(
  request: CubeCommand,
  trace?: (event: CubeToolTrace) => void,
  send: typeof fetch = fetch,
  diagnostics?: CubeToolDiagnostics,
): Promise<string> {
  const { sandbox, script, signal, tool } = request
  const start = performance.now()
  const elapsed = () => Math.round(performance.now() - start)
  const deadline = AbortSignal.timeout(65_000)
  let headersMs: number | null = null
  let firstFrameMs: number | null = null
  let processExitMs: number | null = null
  let phase: CubeToolTrace['phase'] = 'request'
  let status: CubeToolTrace['status'] = 'error'
  let exitCode: number | null = null
  const timing = diagnostics?.measureGuest === true && trace !== undefined ? new GuestTiming() : undefined
  try {
    const payload = Buffer.from(JSON.stringify({
      process: timing?.process(script) ?? { cmd: 'timeout', args: ['60s', 'bash', '-lc', script], cwd: '/workspace', envs: {} },
    }))
    const prefix = Buffer.alloc(5)
    prefix.writeUInt32BE(payload.length, 1)
    const response = await send(`http://49983-${sandbox}.cube.app/process.Process/Start`, {
      method: 'POST',
      headers: { authorization: credentials, 'content-type': 'application/connect+json', 'connect-protocol-version': '1' },
      body: Buffer.concat([prefix, payload]),
      signal: AbortSignal.any([signal, deadline]),
    })
    headersMs = elapsed()
    if (!response.ok || response.body === null) throw new HarnessError(`Sandbox returned HTTP ${response.status}`, 'BENCH_SANDBOX_REQUEST')
    const reader = response.body.getReader()
    phase = 'stream'
    let pending = Buffer.alloc(0)
    let output = Buffer.alloc(0)
    try {
      frames: for (;;) {
        const part = await reader.read()
        if (part.done) {
          phase = 'eof'
          break
        }
        pending = Buffer.concat([pending, part.value])
        while (pending.length >= 5) {
          const flags = pending[0]
          const length = pending.readUInt32BE(1)
          if (length > 4 * 1024 * 1024) throw new HarnessError('Sandbox output frame exceeds 4 MiB', 'BENCH_SANDBOX_FRAME')
          if (pending.length < 5 + length) break
          const body: unknown = JSON.parse(pending.subarray(5, 5 + length).toString())
          const frame = wire.parse(body)
          pending = pending.subarray(5 + length)
          firstFrameMs ??= elapsed()
          if (flags === 2) {
            phase = 'connect-end'
            if (frame.error !== undefined) throw new HarnessError('Sandbox command stream failed', 'BENCH_SANDBOX_STREAM')
            break frames
          }
          if (flags !== 0) throw new HarnessError('Unexpected sandbox frame', 'BENCH_SANDBOX_FRAME')
          const { event } = frame
          if (event?.data !== undefined) {
            const out = Buffer.from(event.data.stdout ?? '', 'base64')
            const err = Buffer.from(event.data.stderr ?? '', 'base64')
            output = Buffer.concat([output, out, timing?.accept(err) ?? err]).subarray(-32_768)
          }
          if (event?.end !== undefined) {
            exitCode = event.end.exitCode ?? 0
            processExitMs = elapsed()
          }
        }
      }
    } finally {
      await reader.cancel()
    }
    const result = timing === undefined ? output.toString('utf8') : Buffer.concat([output, timing.tail()]).subarray(-32_768).toString('utf8')
    if (exitCode === null) throw new HarnessError('Sandbox command produced no exit status', 'BENCH_SANDBOX_STREAM')
    if (exitCode !== 0) throw new HarnessError(`Sandbox command exited with ${exitCode}\n${result}`, 'BENCH_SANDBOX_COMMAND')
    status = 'ok'
    return result || 'Command completed without output.'
  } catch (error) {
    if (signal.aborted) status = 'cancelled'
    else if (deadline.aborted) status = 'timeout'
    throw error
  } finally {
    const elapsedMs = elapsed()
    const captureBash = diagnostics?.captureAllBashCommands === true
      || (diagnostics?.captureSlowCommands === true && (elapsedMs >= SLOW_COMMAND_MS || exitCode === 124))
    const command = trace !== undefined && captureBash && tool === 'bash'
      ? Buffer.from(script)
      : undefined
    trace?.({
      tool, elapsedMs, headersMs, firstFrameMs, processExitMs, phase,
      exitCode: exitCode !== null && exitCode >= -255 && exitCode <= 255 ? exitCode : null,
      status,
      ...timing?.timings(),
      ...(command === undefined ? {} : { command: command.subarray(0, MAX_TRACE_COMMAND_BYTES).toString('utf8') }),
      ...(command !== undefined && command.length > MAX_TRACE_COMMAND_BYTES ? { commandTruncated: true } : {}),
    })
  }
}

const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'"
const output = { schema: { type: 'string' }, render: (_args: object, text: string) => [{ type: 'text' as const, text }] } as const

/**
 * Attach the owned sandbox tools to one Agent scope.
 * @param ctx - Agent scope that owns the tools.
 * @param id - provisioned Cube sandbox ID for this task.
 * @param trace - optional observer for completed tool calls.
 * @param diagnostics - timings and slow command capture for synthetic benchmarks.
 */
export function attachCubeTools(ctx: Context, id: string, trace?: (event: CubeToolTrace) => void, diagnostics?: CubeToolDiagnostics): void {
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error('Benchmark sandbox ID is invalid')
  ctx.tools.restrict({ allow: [] })
  const command = (tool: CubeToolTrace['tool'], script: string, signal: AbortSignal) => runCubeCommand(
    { sandbox: id, script, signal, tool },
    (event) => {
      try {
        trace?.(event)
      } catch (error) {
        ctx.logger.warn('Cube benchmark timing observer failed.', error)
      }
    },
    fetch,
    diagnostics,
  )
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'bash',
    description: 'Run a bash command in the task sandbox with /workspace as the working directory. Returns stdout and stderr.',
    parameters: { command: { type: 'string', required: true } },
    output,
    execute: (args, tool) => command('bash', args.command, tool.signal),
  })))
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'read',
    description: 'Read a text file in the task sandbox. At most 200 lines are returned.',
    parameters: {
      path: { type: 'string', required: true },
      offset: { type: 'integer' },
      limit: { type: 'integer' },
    },
    output,
    execute: (args, tool) => {
      const first = Math.max(1, args.offset ?? 1)
      const count = Math.max(1, Math.min(200, args.limit ?? 200))
      return command('read', `sed -n ${first},${first + count - 1}p -- ${quote(args.path)}`, tool.signal)
    },
  })))
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'write',
    description: 'Write a UTF-8 text file in the task sandbox, replacing any previous file at the same path.',
    parameters: {
      path: { type: 'string', required: true },
      content: { type: 'string', required: true },
    },
    output,
    execute: (args, tool) => {
      const bytes = Buffer.from(args.content).toString('base64')
      return command('write', `printf %s ${quote(bytes)} | base64 -d > ${quote(args.path)}`, tool.signal)
    },
  })))
}
