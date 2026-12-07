/** HTTP client for the TonoAgent internal worker protocol (`/internal/worker/v1`). @module */
import { setTimeout as delay } from 'node:timers/promises'

/** A run leased to this worker. Mirrors the server's `Assignment`. */
export interface Assignment {
  readonly run_id: string
  readonly epoch: number
  readonly attempt: number
  readonly tenant: string
  readonly account: string
  readonly session_id: string
  readonly input: { readonly text: string; readonly files?: readonly string[] }
  readonly snapshot: Snapshot
  readonly previous_runtime_sessions: readonly string[]
  /** Runtime session of the previous done run in this session: the conversation to continue. */
  readonly history_session?: string | null
  /** The previous attempt suspended on an external tool whose result has arrived. */
  readonly resumed_after_wait?: boolean
  readonly lease_ttl_secs: number
  /** The device the run was started from, when its caller said (or its session's hardware target). */
  readonly device?: string | null
}

/** The resolved preset a run executes with. */
export interface Snapshot {
  readonly preset: string
  readonly persona: string
  readonly model: string | null
  readonly runtime_tools: readonly string[]
  readonly gateway_tools: readonly GatewayTool[]
  /** The agent's reasoning effort; absent means the worker's own default. */
  readonly reasoning_effort?: string
}

/** A tool executed by the server on the worker's behalf. */
export interface GatewayTool {
  readonly name: string
  readonly description: string
  readonly parameters: JsonSchemaObject
  readonly replay: 'safe' | 'idempotent' | 'never'
}

/** One JSON Schema node of a gateway tool's parameters (the subset DSH accepts). */
export interface JsonSchemaNode {
  readonly type?: string
  readonly description?: string
  readonly properties?: Readonly<Record<string, JsonSchemaNode>>
  readonly required?: readonly string[]
  readonly additionalProperties?: boolean
  readonly items?: JsonSchemaNode
  readonly enum?: readonly (string | number | boolean | null)[]
}

/** The parameters object of a gateway tool. */
export interface JsonSchemaObject extends JsonSchemaNode {
  readonly type: 'object'
}

/** One conversation item of a run, as the history API shows it. */
export interface TranscriptItem {
  readonly role: 'user' | 'assistant' | 'tool'
  readonly at: string
  readonly text?: string
  readonly reasoning?: string
  readonly interrupted?: true
  readonly tool_calls?: readonly { readonly call_id: string; readonly name: string; readonly arguments: string }[]
  readonly call_id?: string
  readonly name?: string
  readonly is_error?: boolean
}

/** A non-2xx response from the server. */
export class WorkerApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message)
    this.name = 'WorkerApiError'
  }
}

/** A runtime session prefix shared with another session of the same conversation. */
export interface SeedRef {
  readonly session: string
  readonly count: number
}

/** A gateway tool call as recorded in the run's ledger. */
export interface ToolStep {
  readonly call_id: string
  readonly tool: string
  readonly replay: 'safe' | 'idempotent' | 'never'
  readonly status: 'started' | 'waiting' | 'done' | 'error'
  readonly output: unknown
}

/** Thin JSON client; retries transport failures only for calls that are safe to repeat. */
export class WorkerClient {
  constructor(private readonly base: string, private readonly token: string) {}

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    options: { retry?: boolean; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<T> {
    const attempts = options.retry === true ? 4 : 1
    let lastError: unknown
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt > 0) await delay(200 * 2 ** attempt)
      let response: Response
      try {
        const signals = [AbortSignal.timeout(options.timeoutMs ?? 30_000)]
        if (options.signal !== undefined) signals.push(options.signal)
        response = await fetch(this.base + path, {
          method,
          headers: { authorization: `Bearer ${this.token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: AbortSignal.any(signals),
        })
      } catch (error) {
        lastError = error
        if (options.signal?.aborted === true) throw error
        continue
      }
      const text = await response.text()
      if (!response.ok) {
        let code = 'http_error'
        let message = text
        try {
          const parsed = JSON.parse(text) as { error?: { code?: string; message?: string } }
          code = parsed.error?.code ?? code
          message = parsed.error?.message ?? message
        } catch {}
        const error = new WorkerApiError(response.status, code, `${method} ${path}: ${response.status} ${message}`)
        if (response.status >= 500 && attempt + 1 < attempts) {
          lastError = error
          continue
        }
        throw error
      }
      return (text === '' ? undefined : JSON.parse(text)) as T
    }
    throw lastError
  }

  /** Long-poll for up to `slots` runs. */
  lease(workerId: string, runtime: string, slots: number, waitMs: number, signal: AbortSignal): Promise<{ assignments: Assignment[] }> {
    return this.request('POST', '/internal/worker/v1/lease', { worker_id: workerId, runtime, slots, wait_ms: waitMs, resume: true },
      { retry: true, timeoutMs: waitMs + 30_000, signal })
  }

  /** `steering`: held runs with steering input waiting (older servers omit it). */
  heartbeat(
    workerId: string,
    runs: { run_id: string; epoch: number }[],
  ): Promise<{ lost: string[]; cancel: string[]; steering?: string[] }> {
    return this.request('POST', '/internal/worker/v1/heartbeat', { worker_id: workerId, runs }, { retry: true })
  }

  /** Create a runtime session; with `seed`, its first `seed.count` events are shared with `seed.session`. */
  createSession(runId: string, epoch: number, id: string, header: string, seed?: SeedRef): Promise<void> {
    return this.request('POST', `/internal/worker/v1/runs/${runId}/sessions`, { epoch, id, header, ...(seed === undefined ? {} : { seed }) })
  }

  /** Read this run's ledger entry for one tool call without executing anything. */
  async toolStep(runId: string, callId: string): Promise<ToolStep | undefined> {
    try {
      return await this.request('GET', `/internal/worker/v1/runs/${runId}/tools/${encodeURIComponent(callId)}`, undefined, { retry: true })
    } catch (error) {
      if (error instanceof WorkerApiError && error.status === 404) return undefined
      throw error
    }
  }

  async statSession(id: string): Promise<{ header: string; cursor: number; run_id: string } | undefined> {
    try {
      return await this.request('GET', `/internal/worker/v1/sessions/${encodeURIComponent(id)}`, undefined, { retry: true })
    } catch (error) {
      if (error instanceof WorkerApiError && error.status === 404) return undefined
      throw error
    }
  }

  readEvents(id: string, offset: number, limit?: number): Promise<{ events: string[] }> {
    const query = `offset=${offset}${limit === undefined ? '' : `&limit=${limit}`}`
    return this.request('GET', `/internal/worker/v1/sessions/${encodeURIComponent(id)}/events?${query}`, undefined, { retry: true })
  }

  appendEvents(runId: string, epoch: number, id: string, firstSeq: number, events: string[]): Promise<void> {
    return this.request('POST', `/internal/worker/v1/runs/${runId}/sessions/${encodeURIComponent(id)}/events`,
      { epoch, first_seq: firstSeq, events })
  }

  draft(runId: string, epoch: number, attempt: number, text: string, reasoning?: string): Promise<void> {
    return this.request('POST', `/internal/worker/v1/runs/${runId}/draft`,
      { epoch, attempt, text, ...(reasoning === undefined || reasoning === '' ? {} : { reasoning }) })
  }

  emit(runId: string, epoch: number, type: string, data: unknown): Promise<unknown> {
    return this.request('POST', `/internal/worker/v1/runs/${runId}/events`, { epoch, type, data })
  }

  invokeTool(
    runId: string,
    epoch: number,
    callId: string,
    tool: string,
    args: unknown,
    signal: AbortSignal,
  ): Promise<{ ok: boolean; output: unknown; suspended?: boolean }> {
    return this.request('POST', `/internal/worker/v1/runs/${runId}/tools/${encodeURIComponent(callId)}`,
      { epoch, tool, args }, { timeoutMs: 15 * 60_000, signal })
  }

  /**
   * Take input sent into the run: steering input only, or (`all`, at the end of a turn) queued input too.
   * Taken input is consumed on the server, so this is never retried.
   */
  takeInputs(runId: string, epoch: number, all: boolean): Promise<{ inputs: { id: string; text: string }[] }> {
    return this.request('POST', `/internal/worker/v1/runs/${runId}/inputs/take`, { epoch, all })
  }

  finish(
    runId: string,
    epoch: number,
    status: 'done' | 'failed' | 'cancelled',
    result: unknown,
    error: string | null,
    runtimeSession: string | null,
    transcript?: readonly TranscriptItem[],
  ): Promise<unknown> {
    return this.request('POST', `/internal/worker/v1/runs/${runId}/finish`,
      { epoch, status, result, error, runtime_session: runtimeSession, ...(transcript === undefined ? {} : { transcript }) },
      { retry: true })
  }
}
