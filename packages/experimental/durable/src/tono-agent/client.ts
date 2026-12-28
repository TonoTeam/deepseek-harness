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
  readonly input: {
    readonly text: string
    readonly files?: readonly string[]
    /** Uploads (`upl_…`) the model sees with the text, in order. */
    readonly images?: readonly string[]
    /** Context the caller assembled: `system` joins the system prompt, `turn` goes before the input text. */
    readonly context?: { readonly system?: string; readonly turn?: string }
  }
  readonly snapshot: Snapshot
  readonly previous_runtime_sessions: readonly string[]
  /** Runtime session of the previous done run in this session: the conversation to continue. */
  readonly history_session?: string | null
  /** The previous attempt suspended on an external tool whose result has arrived. */
  readonly resumed_after_wait?: boolean
  readonly lease_ttl_secs: number
  /** The device the run was started from, when its caller said (or its session's hardware target). */
  readonly device?: string | null
  /** Receipts of background tasks the session started, handed to the model before the run's input. */
  readonly notes?: readonly string[]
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
  /** Most images the model sees in the conversation, the latest ones; absent means all of them. */
  readonly image_history?: number
  /** `relay`: the run asked for a model, and its model calls go through the server's relay to its model proxy. */
  readonly model_route?: string
  /** What the run's own model takes, as its caller said; only for a relayed run. */
  readonly model_limits?: { readonly context_window_tokens: number; readonly max_output_tokens: number }
  /** When the conversation is compacted, as the agent or the run chose; absent fields follow the model. */
  readonly compaction?: { readonly window_tokens?: number; readonly ratio?: number }
}

/** A tool executed by the server on the worker's behalf. */
export interface GatewayTool {
  readonly name: string
  readonly description: string
  readonly parameters: JsonSchemaObject
  readonly replay: 'safe' | 'idempotent' | 'never'
  /** The server shows this tool's arguments to its subscribers while the model writes them (`tool.draft`). */
  readonly stream_arguments?: boolean
}

/** The tool call the model is writing now, as a streaming draft sends it. */
export interface ToolDraft {
  readonly call_id: string
  readonly name: string
  /** The arguments' raw JSON text so far. */
  readonly arguments: string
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
  /** Bounds and default: DSH's parameter spec cannot carry them, so the worker states them in the description. */
  readonly minimum?: number
  readonly maximum?: number
  readonly minLength?: number
  readonly maxLength?: number
  readonly default?: unknown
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
  /** The images a user message showed the model. */
  readonly images?: readonly { readonly media_type: string; readonly width: number; readonly height: number }[]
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

/**
 * What a gateway call came to: its result; `suspended` (the run was suspended on it and this attempt ends); or
 * `pending` (a remote MCP call still running: the worker parks the run and hears the result with a heartbeat).
 */
export interface ToolCallResult {
  readonly ok: boolean
  readonly output: unknown
  readonly suspended?: boolean
  readonly pending?: boolean
}

/** The result of a call a parked run waits on, from a heartbeat. */
export interface SettledCall {
  readonly run_id: string
  readonly call_id: string
  readonly ok: boolean
  readonly output: unknown
}

/** A gateway tool call as recorded in the run's ledger. */
export interface ToolStep {
  readonly call_id: string
  readonly tool: string
  readonly replay: 'safe' | 'idempotent' | 'never'
  readonly status: 'started' | 'waiting' | 'done' | 'error'
  readonly output: unknown
}

/** Input sent into the run while it works. */
export interface RunInput {
  readonly id: string
  readonly text: string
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

  /** Send raw bytes or read a raw body; retried on transport errors and 5xx when `retry`. 404 reads as undefined. */
  private async bytes(
    method: 'GET' | 'PUT',
    path: string,
    body?: Uint8Array,
    options: { retry?: boolean } = {},
  ): Promise<{ data: Uint8Array; contentType: string } | undefined> {
    const attempts = options.retry === true ? 4 : 1
    let lastError: unknown
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt > 0) await delay(200 * 2 ** attempt)
      let response: Response
      try {
        response = await fetch(this.base + path, {
          method,
          headers: { authorization: `Bearer ${this.token}`, ...(body === undefined ? {} : { 'content-type': 'application/octet-stream' }) },
          ...(body === undefined ? {} : { body }),
          signal: AbortSignal.timeout(120_000),
        })
      } catch (error) {
        lastError = error
        continue
      }
      if (response.status === 404) return undefined
      if (!response.ok) {
        const text = await response.text()
        let code = 'http_error'
        try {
          code = (JSON.parse(text) as { error?: { code?: string } }).error?.code ?? code
        } catch {}
        const error = new WorkerApiError(response.status, code, `${method} ${path}: ${response.status} ${text}`)
        if (response.status >= 500 && attempt + 1 < attempts) {
          lastError = error
          continue
        }
        throw error
      }
      return { data: new Uint8Array(await response.arrayBuffer()), contentType: response.headers.get('content-type') ?? '' }
    }
    throw lastError
  }

  /** The bytes of an upload the run's input lists. */
  async readUpload(runId: string, upload: string): Promise<{ data: Uint8Array; contentType: string }> {
    const found = await this.bytes('GET', `/internal/worker/v1/runs/${runId}/uploads/${encodeURIComponent(upload)}`, undefined, { retry: true })
    if (found === undefined) throw new WorkerApiError(404, 'not_found', `upload ${upload} of run ${runId} is not readable`)
    return found
  }

  /** An image of the run's conversation, as the runtime normalized it, by its sha256; undefined if unknown. */
  async readAttachment(runId: string, sha256: string): Promise<Uint8Array | undefined> {
    return (await this.bytes('GET', `/internal/worker/v1/runs/${runId}/attachments/${sha256}`, undefined, { retry: true }))?.data
  }

  /** Keep a normalized image for the run's conversation (idempotent: the id is the bytes' sha256). */
  async writeAttachment(runId: string, epoch: number, sha256: string, data: Uint8Array): Promise<void> {
    await this.bytes('PUT', `/internal/worker/v1/runs/${runId}/attachments/${sha256}?epoch=${epoch}`, data, { retry: true })
  }

  /** Long-poll for up to `slots` runs. */
  lease(workerId: string, runtime: string, slots: number, waitMs: number, signal: AbortSignal): Promise<{ assignments: Assignment[] }> {
    return this.request('POST', '/internal/worker/v1/lease', { worker_id: workerId, runtime, slots, wait_ms: waitMs, resume: true },
      { retry: true, timeoutMs: waitMs + 30_000, signal })
  }

  /**
   * `steering`: held runs with steering input waiting (older servers omit it). `pending` lists the calls a parked
   * run waits on; `settled` carries the results of those that ended.
   */
  heartbeat(
    workerId: string,
    runs: { run_id: string; epoch: number; pending?: string[] }[],
  ): Promise<{ lost: string[]; cancel: string[]; steering?: string[]; settled?: SettledCall[] }> {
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

  /** Publish the attempt's streaming draft; `tool` absent clears the server's tool draft. */
  draft(runId: string, epoch: number, attempt: number, text: string, reasoning?: string, tool?: ToolDraft): Promise<void> {
    return this.request('POST', `/internal/worker/v1/runs/${runId}/draft`, {
      epoch, attempt, text,
      ...(reasoning === undefined || reasoning === '' ? {} : { reasoning }),
      ...(tool === undefined ? {} : { tool }),
    })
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
    parkAfterMs?: number,
  ): Promise<ToolCallResult> {
    return this.request('POST', `/internal/worker/v1/runs/${runId}/tools/${encodeURIComponent(callId)}`,
      { epoch, tool, args, ...(parkAfterMs === undefined ? {} : { park_after_ms: parkAfterMs }) },
      { timeoutMs: 15 * 60_000, signal })
  }

  /**
   * Give up a run parked on a remote MCP call: the server suspends the run on it (`suspended`), or hands back the
   * call's result if it already ended. Not retried: a repeat after the run suspended is refused.
   */
  suspendTool(runId: string, epoch: number, callId: string): Promise<ToolCallResult> {
    return this.request('POST', `/internal/worker/v1/runs/${runId}/tools/${encodeURIComponent(callId)}/suspend`, { epoch })
  }

  /**
   * Take input sent into the run: steering input only, or (`all`, at the end of a turn) queued input too.
   * `held` are the ids of the run's inputs its Session holds: any other one taken before is returned again, by this
   * attempt or an earlier one, so repeating the call loses nothing.
   */
  takeInputs(runId: string, epoch: number, all: boolean, held: readonly string[]): Promise<{ inputs: RunInput[] }> {
    return this.request('POST', `/internal/worker/v1/runs/${runId}/inputs/take`, { epoch, all, held }, { retry: true })
  }

  /** Settle the run. `done` is refused (`inputs_pending`) while input waits for it that is not among `held`. */
  finish(
    runId: string,
    epoch: number,
    status: 'done' | 'failed' | 'cancelled',
    result: unknown,
    error: string | null,
    runtimeSession: string | null,
    held: readonly string[],
    transcript?: readonly TranscriptItem[],
  ): Promise<unknown> {
    return this.request('POST', `/internal/worker/v1/runs/${runId}/finish`,
      { epoch, status, result, error, runtime_session: runtimeSession, held, ...(transcript === undefined ? {} : { transcript }) },
      { retry: true })
  }
}
