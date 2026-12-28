/** A stateless DSH runtime worker for TonoAgent: leases runs, executes Turns, settles them. @module */
import { createHash, randomUUID } from 'node:crypto'
import { chmod, mkdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { AttachmentStore, ImageAttachmentRef, ImageMediaType } from '@deepseek-ai/dsh-attachment'
import type { ImageOffloadTarget } from '@deepseek-ai/dsh-compaction-image-offload/projection'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { createUserMessage, freezeMessage, MessageId, ReasoningEffortId, type ImageBlock, type UserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId, TOOL_NOT_STARTED, TOOL_OUTCOME_UNKNOWN, interruptedTurnClosers, type Session, type SessionEvent, type SessionSeq } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  WorkerApiError, type Assignment, type GatewayTool, type JsonSchemaNode, type JsonSchemaObject, type SeedRef, type TranscriptItem,
  type ToolCallResult, type ToolDraft, type WorkerClient,
  type RunInput, type Snapshot,
} from './client.ts'
import { limitsSessions, sessionLimits } from './limits.ts'
import { admit, LoadMonitor, overloaded, shouldCool, type LoadSample } from './load.ts'
import { effortFor, GATEWAY_PROVIDER, type GatewayModel, type GatewayModels } from './models.ts'
import type { ServerPersistence } from './persistence.ts'

/** The content of one user message the worker sends. */
type UserContent = UserMessage['content']

type PromptSections = {
  section(section: { name: string; text: string; order: number; interpolate?: boolean; replacement?: string }): () => void
}

export interface TonoWorkerOptions {
  readonly workerId?: string | undefined
  readonly runtime: string
  readonly slots: number
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: ReasoningEffortId | undefined
  /**
   * Parking: a remote MCP call still running after this long answers `pending`, and the run waits in memory
   * without using a slot. 0 turns parking off (the server then suspends the run after its own window).
   */
  readonly parkAfterMs?: number | undefined
  /** Longest a run stays parked before it is suspended on the call (the cold path). */
  readonly parkSecs?: number | undefined
  /** Most runs parked at once; past that a run is suspended at once instead. */
  readonly maxParked?: number | undefined
  /** No new runs while the event loop was held up longer than this in the last second (ms); 0 turns it off. */
  readonly maxLagMs?: number | undefined
  /**
   * No new runs while the process uses more than this share of its memory limit; 0.05 above it, parked runs are
   * suspended to give memory back.
   */
  readonly maxMemory?: number | undefined
  /** The model gateway's list: which models run over its OpenAI API instead of the worker's provider. */
  readonly models?: GatewayModels | undefined
}

/** The run and attempt a runtime session (`tono-<run>-<attempt>`) belongs to. */
function sessionRun(sessionId: string | undefined): { run: string; attempt: string } | undefined {
  const [, run, attempt] = /^tono-(.+)-(\d+)$/.exec(sessionId ?? '') ?? []
  return run === undefined || attempt === undefined ? undefined : { run, attempt }
}

/**
 * The run a runtime session belongs to.
 * @param sessionId - id of the runtime session.
 * @returns the run id, or undefined for a session no run opened.
 */
export function runOf(sessionId: string): string | undefined {
  return sessionRun(sessionId)?.run
}

/** A call a parked run waits on. */
interface Parked {
  /** When asking for its cold path last failed (it is not asked again for a while to give memory back). */
  coldFailedAt?: number | undefined
  /** The run is gone (its cold path was refused): the heartbeat ends it. */
  gone?: boolean | undefined
  /** When the run parked on it. */
  readonly since: number
  resolve(result: ToolCallResult): void
  reject(error: unknown): void
  /** Stop the waiter's timer and listener and forget it. */
  release(): void
  /** The call's result, held until a slot is free for the run to go on with it. */
  result?: ToolCallResult
  /** The cold path in progress for this call, so it is asked for once. */
  cooling?: Promise<void> | undefined
}

interface Outcome {
  status: 'done' | 'failed' | 'cancelled'
  text: string | null
  error: string | null
  /** The runtime session whose committed Turn this is; the next run in the conversation starts from it. */
  session?: string
}

/** Settle a Turn from its committed Session events, or `undefined` while it is unfinished. */
function outcome(events: readonly SessionEvent[]): Outcome | undefined {
  const end = events.findLast(event => event.type === 'turn/end')?.data.reason
  if (end === undefined || end.kind === 'interrupted') return undefined
  if (end.kind === 'aborted') return end.reason.kind === 'user' ? { status: 'cancelled', text: null, error: null } : undefined
  if (end.kind === 'completed') {
    const message = events.findLast(event => event.type === 'assistant/message')?.data.message
    const text = message?.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('')
    if (text) return { status: 'done', text, error: null }
    return { status: 'failed', text: null, error: 'EMPTY_RESULT' }
  }
  return { status: 'failed', text: null, error: end.kind === 'error' ? end.error.code : end.kind }
}

interface Active {
  readonly assignment: Assignment
  agent?: Agent
  lost: boolean
  cancelled: boolean
  /** Progress events sent to the server, in order; awaited before the run settles. */
  emits: Promise<void>
  /** Ids of the inputs the run's Session holds; the server hands every other one it gave out once more. */
  readonly held: Set<string>
  /** Tool names by call id, for the matching results. */
  readonly calls: Map<string, string>
  /** Gateway calls in flight. */
  inflight: number
  /** Remote MCP calls the run is parked on, by call id. */
  readonly parked: Map<string, Parked>
}

/** A run whose every gateway call in flight is parked: it waits without using a slot. */
function isParked(run: Active): boolean {
  return run.parked.size > 0 && run.parked.size >= run.inflight
}

/** Longest text of one tool argument or result in progress events and transcripts. */
const ACTIVITY_LIMIT = 2000
/** Longest reasoning kept per assistant message in transcripts and progress events. */
const REASONING_LIMIT = 20_000

function clip(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}

function blockText(content: readonly { type: string; text?: string }[], type: string): string {
  return content.flatMap(block => block.type === type && typeof block.text === 'string' ? [block.text] : []).join('')
}

/** The run's conversation items from its runtime session events (after the conversation history). */
function transcript(events: readonly SessionEvent[]): TranscriptItem[] {
  const items: TranscriptItem[] = []
  const names = new Map<string, string>()
  for (const event of events) {
    const at = new Date(event.time).toISOString()
    if (event.type === 'user/message') {
      const message = event.data
      if (message.source.kind !== 'user') continue
      // What the user said: without the task receipts and app context put in front of it.
      const text = blockText(message.content.filter(block => !injected(block)), 'text')
      const images = imageRefs(message.content).map(ref => ({ media_type: ref.mediaType, width: ref.width, height: ref.height }))
      // Resume notes are the worker's own, not the user's.
      if (text === '' || text.startsWith(RESUME_NOTE) || text.startsWith(WAIT_NOTE)) continue
      items.push({ role: 'user', at, text, ...(images.length === 0 ? {} : { images }) })
    } else if (event.type === 'assistant/message') {
      const { content } = event.data.message
      const calls = content.flatMap(block => block.type === 'tool-call'
        ? [{ call_id: block.id as string, name: block.name, arguments: clip(block.arguments, ACTIVITY_LIMIT) }] : [])
      for (const call of calls) names.set(call.call_id, call.name)
      const reasoning = blockText(content, 'reasoning')
      items.push({
        role: 'assistant', at, text: blockText(content, 'text'),
        ...(reasoning === '' ? {} : { reasoning: clip(reasoning, REASONING_LIMIT) }),
        ...(calls.length === 0 ? {} : { tool_calls: calls }),
        ...(event.data.interrupted === true ? { interrupted: true as const } : {}),
      })
    } else if (event.type === 'tool/result') {
      const { message } = event.data
      const callId = message.toolCallId as string
      items.push({ role: 'tool', at, call_id: callId, name: names.get(callId) ?? '', is_error: message.isError === true,
        text: clip(blockText(message.content, 'text'), ACTIVITY_LIMIT) })
    }
  }
  return items
}

type ValueSpec = Record<string, unknown>
type ParameterSpec = Record<string, ValueSpec>

/** Convert one JSON Schema node into DSH's value spec, recursively (nested objects need explicit openness). */
/** The bounds and default of a schema node, as words: DSH's parameter spec has no field for them, and a tool that
 * refuses `limit: 50` against `maximum: 20` must still tell the model so before the call. */
function constraints(schema: JsonSchemaNode): string | undefined {
  const parts: string[] = []
  const min = schema.minimum
  const max = schema.maximum
  if (min !== undefined && max !== undefined) parts.push(`${min} to ${max}`)
  else if (min !== undefined) parts.push(`at least ${min}`)
  else if (max !== undefined) parts.push(`at most ${max}`)
  if (schema.minLength !== undefined && schema.maxLength !== undefined) {
    parts.push(schema.minLength === schema.maxLength
      ? `exactly ${schema.minLength} characters`
      : `${schema.minLength} to ${schema.maxLength} characters`)
  } else if (schema.minLength !== undefined) parts.push(`at least ${schema.minLength} characters`)
  else if (schema.maxLength !== undefined) parts.push(`at most ${schema.maxLength} characters`)
  if (schema.default !== undefined) parts.push(`default ${JSON.stringify(schema.default)}`)
  return parts.length === 0 ? undefined : parts.join('; ')
}

function valueSpec(schema: JsonSchemaNode): ValueSpec {
  const bounds = constraints(schema)
  const description = [schema.description, bounds === undefined ? undefined : `(${bounds})`]
    .filter(part => part !== undefined && part !== '').join(' ')
  const annotations = description === '' ? {} : { description }
  switch (schema.type) {
    case 'object':
      return { ...annotations, type: 'object', additionalProperties: schema.additionalProperties ?? true,
        ...(schema.properties === undefined ? {} : { properties: parameterSpec(schema) }) }
    case 'array':
      return { ...annotations, type: 'array', ...(schema.items === undefined ? {} : { items: valueSpec(schema.items) }) }
    case undefined:
      return { ...annotations, type: 'json' }
    default:
      return { ...annotations, type: schema.type, ...(schema.enum === undefined || schema.enum.length === 0 ? {} : { enum: schema.enum }) }
  }
}

/** Convert the gateway's JSON Schema object into DSH's parameter spec. */
function parameterSpec(schema: JsonSchemaObject | JsonSchemaNode): ParameterSpec {
  const required = new Set(schema.required ?? [])
  const spec: ParameterSpec = {}
  for (const [name, property] of Object.entries(schema.properties ?? {})) {
    spec[name] = { ...valueSpec(property), ...(required.has(name) ? { required: true as const } : {}) }
  }
  return spec
}

/** What a new attempt Session starts from: the conversation so far, or an earlier attempt to go on from. */
interface Start {
  readonly events: SessionEvent[]
  readonly base?: SeedRef | undefined
  /** Set when the earlier attempt ended its last turn: that turn's outcome. */
  readonly answered?: Outcome | undefined
  /** Set when resuming: the message that continues the interrupted turn instead of the run's input. */
  readonly continuation?: string | undefined
  /** Set when resuming a turn cut off before its first step: the model never saw its message, which is queued again. */
  readonly unread?: boolean | undefined
}

/** The pi-ai route (tests/tono-agent.overlay.yml) that reaches the server's model relay, and the one alias it serves.
 * The route key is pi-ai's OpenRouter vendor only so that requests carry `x-session-id`; it points at the relay. */
const RELAY_PROVIDER = 'openrouter'
const RELAY_MODEL = 'tono-selected'

/** Whether a run's model calls go through its agent's model proxy (the server's `model_route`). */
function relayed(snapshot: Snapshot): boolean {
  return snapshot.model_route === 'relay'
}

/** How the server starts a background task's receipt (a note, not something the user said). */
const TASK_NOTE_PREFIX = '[Background task finished]'
/** How the caller's per-turn context starts in the opening user message (not something the user said). */
const TURN_CONTEXT_PREFIX = '[Context from the app]'

/** A text block the worker or server put into a user message, not the user's own words. */
function injected(block: { type: string; text?: string }): boolean {
  return block.type === 'text' && typeof block.text === 'string'
    && (block.text.startsWith(TASK_NOTE_PREFIX) || block.text.startsWith(TURN_CONTEXT_PREFIX))
}

/** The last per-turn context block the conversation already holds, if any. */
function lastTurnContext(events: readonly SessionEvent[]): string | undefined {
  for (const event of [...events].reverse()) {
    if (event.type !== 'user/message') continue
    const block = event.data.content.find(b => b.type === 'text' && b.text.startsWith(TURN_CONTEXT_PREFIX))
    if (block !== undefined && block.type === 'text') return block.text
  }
  return undefined
}

const RESUME_NOTE = 'The previous attempt at this task was interrupted (the worker running it stopped). Everything above '
  + 'is preserved: your earlier messages and the tool results that were recorded. Continue the same task from where it '
  + 'stopped and finish it. Do not repeat a tool call that already succeeded.'
const WAIT_NOTE = 'The tool you were waiting on (an external tool or the user\'s answers) has returned; its result is above. '
  + 'Continue the task from there.'
const LEDGER_OUTPUT_LIMIT = 4000
/** Longest streaming draft sent to the server, in characters (the final result is not limited by this). */
const DRAFT_LIMIT = 262_144
/**
 * Longest streaming tool arguments sent to the server, in characters, as the server keeps them: above a 256 KiB
 * `stage_frame` payload, since the raw JSON text carries escapes (the call itself is not limited by this).
 */
const TOOL_DRAFT_LIMIT = 524_288
/** Extra wait between draft publishes per KiB of streaming tool arguments, since each publish resends them whole. */
const TOOL_DRAFT_MS_PER_KIB = 1
/** Longest wait between two draft publishes. */
const DRAFT_INTERVAL_MAX_MS = 1000

/** `text` cut to `limit` UTF-16 units, never between the halves of a surrogate pair. */
function cut(text: string, limit: number): string {
  if (text.length <= limit) return text
  const end = text.charCodeAt(limit - 1) >= 0xD800 && text.charCodeAt(limit - 1) <= 0xDBFF ? limit - 1 : limit
  return text.slice(0, end)
}
/**
 * Shortest time between two draft publishes. The first text of a turn goes out at once (a voice product starts
 * speaking on it); later text is gathered for this long, since each publish rewrites the whole draft.
 */
const DRAFT_INTERVAL_MS = 100
/**
 * How often held leases are extended. Cancellation and steering reach the run on the reply, so this is also how long
 * an interrupted run may keep going.
 */
const HEARTBEAT_MS = 1000
/** How long a remote MCP call runs before the run parks on it, unless the worker is configured otherwise. */
const DEFAULT_PARK_AFTER_MS = 2000
/** How long a run stays parked before it is suspended on its call. */
const DEFAULT_PARK_SECS = 120
/** Parked runs allowed per slot. */
const DEFAULT_PARKED_PER_SLOT = 4
/** No new runs while the event loop was held up longer than this, by default. */
const DEFAULT_MAX_LAG_MS = 250
/** No new runs past this share of the memory limit, by default. */
const DEFAULT_MAX_MEMORY = 0.8
/** Load samples in a row over the cooling threshold before a parked run is suspended for memory. */
const COOL_AFTER_SAMPLES = 3
/** Least time between two parked runs suspended for memory. */
const COOL_EVERY_MS = 10_000
/** Wait before asking again for a cold path that failed. */
const COLD_RETRY_MS = 5000

/**
 * Keep the model's view of the conversation's images within `limit`, counting the `incoming` images of the turn about
 * to start: when they would exceed it, the oldest images of the history become a line of text naming them (a durable
 * `image/offload` decision, the one an over-budget model route asks for, so replays and later attempts see the same).
 * It drops down to half the window at once, so the conversation's cached prefix changes once per half window of new
 * images rather than on every one. The turn's own images are never dropped here.
 */
function offloadBeyondWindow(session: Session, limit: number, incoming: number): void {
  type Seen = { seq: SessionSeq; indexes: number[] }
  const retained: Seen[] = []
  let count = 0
  for (const seq of session.surface.nodes) {
    // The same reads the image offload plugin makes; the surface nodes index the durable log.
    // oxlint-disable-next-line typescript/no-deprecated
    const event = session.eventAt(seq)
    if (event === undefined || (event.type !== 'user/message' && event.type !== 'tool/result')) continue
    const message = session.deriveEventMessage(event)
    if (message === null) continue
    const indexes: number[] = []
    let index = 0
    for (const block of message.content) {
      if (block.type !== 'image') continue
      if (block.offloaded !== true) indexes.push(index)
      index += 1
    }
    if (indexes.length > 0) {
      retained.push({ seq, indexes })
      count += indexes.length
    }
  }
  if (count + incoming <= limit) return
  let drop = count - Math.max(0, Math.ceil(limit / 2) - incoming)
  const targets: ImageOffloadTarget[] = []
  for (const { seq, indexes } of retained) {
    if (drop <= 0) break
    const taken = indexes.slice(0, drop)
    drop -= taken.length
    targets.push({ seq, imageIndexes: taken })
  }
  if (targets.length > 0) session.append('image/offload', { targets })
}

/** The streaming text of a turn, and a wake-up for its publisher when it grows. */
interface Draft {
  text: string
  reasoning: string
  /** The tools whose arguments stream (`stream_arguments`), by name. */
  readonly streaming: ReadonlySet<string>
  /** Calls to those tools being written, by stream block index (deltas of several blocks may interleave). */
  readonly calls: Map<number, { call_id: string; name: string; arguments: string }>
  /** The call whose arguments grew last: the one the draft shows. */
  tool?: { call_id: string; name: string; arguments: string } | undefined
  changed?: (() => void) | undefined
}

function shown(output: unknown): string {
  const text = JSON.stringify(output)
  return text.length > LEDGER_OUTPUT_LIMIT ? `${text.slice(0, LEDGER_OUTPUT_LIMIT)}…` : text
}

/** The image references in a list of content blocks. */
function imageRefs(content: readonly { type: string }[]): ImageAttachmentRef[] {
  return content.flatMap(block => block.type === 'image' ? [(block as ImageBlock).attachment] : [])
}

/** Every image a conversation's events refer to (user messages and tool results alike), each once. */
function eventImages(events: readonly SessionEvent[]): ImageAttachmentRef[] {
  const found = new Map<string, ImageAttachmentRef>()
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item)
    } else if (value !== null && typeof value === 'object') {
      const record = value as Record<string, unknown>
      const attachment = record.attachment as ImageAttachmentRef | undefined
      if (record.type === 'image' && typeof attachment?.attachmentId === 'string') found.set(String(attachment.attachmentId), attachment)
      else for (const item of Object.values(record)) visit(item)
    }
  }
  visit(events)
  return [...found.values()]
}

/** The image type of `data` from its signature, or the type the upload declared. */
function sniffImage(data: Uint8Array, declared: string): ImageMediaType {
  const starts = (...bytes: number[]) => bytes.every((byte, i) => data[i] === byte)
  if (starts(0x89, 0x50, 0x4e, 0x47)) return 'image/png'
  if (starts(0xff, 0xd8, 0xff)) return 'image/jpeg'
  if (starts(0x47, 0x49, 0x46, 0x38)) return 'image/gif'
  if (starts(0x52, 0x49, 0x46, 0x46) && data[8] === 0x57 && data[9] === 0x45 && data[10] === 0x42 && data[11] === 0x50) return 'image/webp'
  return (declared.split(';')[0] ?? '').trim().toLowerCase() as ImageMediaType
}

function prompt(assignment: Assignment): string {
  const files = assignment.input.files ?? []
  if (files.length === 0) return assignment.input.text
  return `${assignment.input.text}\n\nAttached uploads (copy into the sandbox with load_file before reading): ${files.join(', ')}`
}

/** The sha256 hex of a normalized image (its attachment id is `sha256:<hex>`). */
function sha256Of(ref: ImageAttachmentRef): string {
  const match = /^sha256:([a-f0-9]{64})$/.exec(String(ref.attachmentId))
  if (match?.[1] === undefined) throw new HarnessError(`unexpected attachment id ${String(ref.attachmentId)}`, 'TONO_AGENT_ATTACHMENT_ID')
  return match[1]
}

/** Leases runs from TonoAgent and runs each as one DSH Turn in an independent attempt Session. */
export class TonoWorker {
  readonly workerId: string
  private readonly stop = new AbortController()
  private readonly active = new Map<string, Active>()
  private readonly drafts = new WeakMap<Agent, Draft>()
  private readonly stopStream: () => void
  private readonly loops: Promise<void>[]
  /** Set while the worker stops: no more leasing. */
  private closing = false
  /** Wakes a lease loop that waits for a free slot (a run parked). */
  private waiter?: (() => void) | undefined
  /** A wake that came while the lease loop was not waiting. */
  private woken = false
  /** Aborted first when the worker stops, so no lease is taken after that. */
  private readonly leasing = new AbortController()
  /** Parked calls whose result arrived, waiting for a slot, oldest first. */
  private readonly ready: { run: Active; callId: string }[] = []
  /** Samples load once a second on its own timer; memory pressure gives memory back from parked runs. */
  private readonly load = new LoadMonitor((sample) => { this.onLoad(sample) })
  /** Load samples in a row over the cooling threshold, and when a parked run was last suspended for memory. */
  private tight = 0
  private cooledAt = 0
  /** Why the worker stopped taking runs, while it does. */
  private holding: 'lag' | 'memory' | undefined

  constructor(private readonly ctx: Context, private readonly client: WorkerClient,
    private readonly persistence: ServerPersistence, private readonly options: TonoWorkerOptions) {
    this.workerId = options.workerId ?? `dsh-${randomUUID()}`
    const stopDrafts = ctx.on('agent/assistant-stream', ({ agent, frame }) => {
      const draft = this.drafts.get(agent)
      if (draft === undefined) return
      if (frame.type === 'start' || frame.type === 'end') {
        // A new model attempt starts over; an ended one (finished or abandoned) writes no more arguments.
        if (frame.type === 'start') {
          draft.text = ''
          draft.reasoning = ''
        }
        draft.calls.clear()
        draft.tool = undefined
      }
      if (frame.type === 'chunk' && frame.chunk.type === 'tool-call-delta') {
        const { chunk } = frame
        let call = draft.calls.get(chunk.index)
        // The first delta of a call names its tool; a call to a tool that does not stream is never tracked, nor one
        // whose id the server would refuse (a refused publish would hold back the text draft too).
        if (call === undefined && chunk.name !== undefined && draft.streaming.has(chunk.name)
          && chunk.id !== '' && Buffer.byteLength(chunk.id) <= 256 && Buffer.byteLength(chunk.name) <= 128) {
          call = { call_id: chunk.id, name: chunk.name, arguments: '' }
          draft.calls.set(chunk.index, call)
        }
        if (call !== undefined && call.arguments.length < TOOL_DRAFT_LIMIT) {
          call.arguments = cut(call.arguments + chunk.argumentsDelta, TOOL_DRAFT_LIMIT)
          draft.tool = call
        }
      }
      // A complete call writes no more arguments. Its draft stays, so its last arguments are still published: the
      // server drops it once the call is made, and the attempt's `end` clears it here.
      if (frame.type === 'chunk' && frame.chunk.type === 'block-end') draft.calls.delete(frame.chunk.index)
      // Keep the beginning: clients render a streaming draft from its start (the server keeps the same prefix).
      if (frame.type === 'chunk' && frame.chunk.type === 'text-delta' && draft.text.length < DRAFT_LIMIT) {
        draft.text = (draft.text + frame.chunk.text).slice(0, DRAFT_LIMIT)
      }
      if (frame.type === 'chunk' && frame.chunk.type === 'reasoning-delta' && draft.reasoning.length < DRAFT_LIMIT) {
        draft.reasoning = (draft.reasoning + frame.chunk.text).slice(0, DRAFT_LIMIT)
      }
      draft.changed?.()
    })
    // Durable progress for UIs: every tool call and result (runtime tools included) and each committed assistant
    // message, as `runtime.*` run events.
    const stopActivity = ctx.on('session/event', (session, event) => {
      const [, runId, attempt] = /^tono-(.+)-(\d+)$/.exec(session.id) ?? []
      const run = runId === undefined ? undefined : this.active.get(runId)
      if (run === undefined || String(run.assignment.attempt) !== attempt) return
      if (event.type === 'tool/call') {
        run.calls.set(event.data.callId as string, event.data.name)
        this.progress(run, 'tool.started', { call_id: event.data.callId, name: event.data.name,
          arguments: clip(event.data.arguments, ACTIVITY_LIMIT) })
      } else if (event.type === 'tool/result') {
        const { message } = event.data
        this.progress(run, 'tool.finished', { call_id: message.toolCallId, name: run.calls.get(message.toolCallId as string) ?? '',
          is_error: message.isError === true, output: clip(blockText(message.content, 'text'), ACTIVITY_LIMIT) })
      } else if (event.type === 'assistant/message') {
        const { content } = event.data.message
        const reasoning = blockText(content, 'reasoning')
        this.progress(run, 'assistant.message', {
          text: blockText(content, 'text'),
          ...(reasoning === '' ? {} : { reasoning: clip(reasoning, REASONING_LIMIT) }),
          tool_calls: content.flatMap(block => block.type === 'tool-call' ? [{ call_id: block.id, name: block.name }] : []),
          ...(event.data.interrupted === true ? { interrupted: true } : {}),
        })
      }
    })
    this.stopStream = () => {
      stopDrafts()
      stopActivity()
    }
    this.loops = [this.leaseLoop(), this.heartbeatLoop()]
  }

  /**
   * The account (and device) of the run a runtime session (`tono-<run>-<attempt>`) belongs to, while that
   * attempt runs here: what the model gateway bills the session's requests to.
   */
  identity(sessionId: string | undefined): { readonly account: string; readonly device?: string } | undefined {
    const named = sessionRun(sessionId)
    const run = named === undefined ? undefined : this.active.get(named.run)
    if (run === undefined || String(run.assignment.attempt) !== named?.attempt) return undefined
    const { account, device } = run.assignment
    return device === undefined || device === null ? { account } : { account, device }
  }

  /**
   * Stop leasing, suspend parked runs on their calls (any worker continues them when the calls end), interrupt
   * active runs (their leases expire and another worker resumes them).
   */
  async close(): Promise<void> {
    this.closing = true
    // First of all: input a run took and has not started stays queued in its stored session, for the next worker.
    this.persistence.seal()
    this.leasing.abort()
    this.wake()
    // The model providers go away together with this worker: interrupt the runs before a call fails for that.
    for (const run of this.active.values()) if (run.parked.size === 0) run.agent?.cancel({ kind: 'disposed' })
    const parked = [...this.active.values()].flatMap((run) => {
      const call = run.parked.keys().next().value
      return call === undefined ? [] : [this.goCold(run, call, 'the worker is stopping')]
    })
    await Promise.race([Promise.allSettled(parked), delay(3000)])
    this.stop.abort()
    this.load.close()
    for (const run of this.active.values()) run.agent?.cancel({ kind: 'disposed' })
    await Promise.allSettled(this.loops)
    this.stopStream()
  }

  private async leaseLoop(): Promise<void> {
    const { signal } = this.stop
    const running = new Set<Promise<void>>()
    while (!signal.aborted && !this.closing) {
      // Parked runs whose results arrived go on before new runs are taken; a loaded process takes none.
      const sample = this.load.latest
      const open = this.options.slots - this.busy() - this.ready.length
      const free = admit(open, this.active.size === 0, sample, this.limits)
      if (open > 0) this.noteHolding(free === 0 ? overloaded(sample, this.limits) : undefined, sample)
      if (free <= 0) {
        // A run ending or parking frees a slot; while load holds back, look again with the next sample.
        await this.changed(open > 0 ? HEARTBEAT_MS : undefined)
        continue
      }
      let assignments: Assignment[] = []
      try {
        assignments = (await this.client.lease(this.workerId, this.options.runtime, free, 10_000,
          AbortSignal.any([signal, this.leasing.signal]))).assignments
      } catch (error) {
        if (signal.aborted || this.closing) break
        this.ctx.logger.warn('TonoAgent lease failed.', error)
        await delay(1000, undefined, { signal }).catch(() => {})
        continue
      }
      for (const assignment of assignments) {
        const state: Active = { assignment, lost: false, cancelled: false, emits: Promise.resolve(), held: new Set(), calls: new Map(),
          inflight: 0, parked: new Map() }
        this.active.set(assignment.run_id, state)
        const work = this.execute(state)
          .catch((error: unknown) => { this.ctx.logger.warn(`TonoAgent run ${assignment.run_id} failed in the worker.`, error) })
          .finally(() => {
            this.active.delete(assignment.run_id)
            running.delete(work)
            this.admitReady()
            this.wake()
          })
        running.add(work)
      }
    }
    await Promise.allSettled(running)
  }

  private async heartbeatLoop(): Promise<void> {
    const { signal } = this.stop
    while (!signal.aborted) {
      await delay(HEARTBEAT_MS, undefined, { signal }).catch(() => {})
      if (signal.aborted || this.active.size === 0) continue
      const runs = [...this.active.values()].map(run => ({ run_id: run.assignment.run_id, epoch: run.assignment.epoch,
        ...(run.parked.size === 0 ? {} : { pending: [...run.parked].filter(([, w]) => w.result === undefined).map(([id]) => id) }) }))
      try {
        const { lost, cancel, steering, settled } = await this.client.heartbeat(this.workerId, runs)
        for (const call of settled ?? []) {
          const run = this.active.get(call.run_id)
          const waiter = run?.parked.get(call.call_id)
          if (run === undefined || waiter === undefined || waiter.result !== undefined) continue
          waiter.result = { ok: call.ok, output: call.output }
          this.ready.push({ run, callId: call.call_id })
        }
        this.admitReady()
        for (const id of lost) {
          const run = this.active.get(id)
          if (run === undefined) continue
          run.lost = true
          run.agent?.cancel({ kind: 'hook', reason: 'TonoAgent lease lost' })
        }
        for (const id of cancel) {
          const run = this.active.get(id)
          if (run === undefined || run.cancelled) continue
          run.cancelled = true
          run.agent?.cancel({ kind: 'user' })
        }
        for (const id of steering ?? []) {
          const run = this.active.get(id)
          if (run?.agent === undefined || run.cancelled || run.lost) continue
          // Only while a turn runs (it has a draft): between turns `execute` takes this input with the queued one, and
          // an idle agent would answer it in a turn nobody waits for.
          if (!this.drafts.has(run.agent)) continue
          void this.steer(run, run.agent)
        }
      } catch (error) {
        this.ctx.logger.warn('TonoAgent heartbeat failed.', error)
      }
    }
  }

  /** Send one progress event, after the ones before it. Progress is best effort: a failure is only logged. */
  private progress(run: Active, type: string, data: unknown): void {
    const { run_id: id, epoch } = run.assignment
    run.emits = run.emits.then(async () => {
      if (run.lost) return
      try {
        await this.client.emit(id, epoch, type, data)
      } catch (error) {
        this.ctx.logger.debug(`TonoAgent run ${id}: progress event ${type} failed.`, error)
      }
    })
  }

  /**
   * The messages of the inputs the run's Session does not hold yet, to be sent to its agent at once. A message has its
   * input's id: that is how another attempt knows which inputs the stored Session holds.
   */
  private admit(run: Active, inputs: readonly RunInput[]): UserMessage[] {
    return inputs.flatMap(({ id, text }) => {
      if (run.held.has(id)) return []
      run.held.add(id)
      return [freezeMessage({ role: 'user', id: MessageId(id), content: [{ type: 'text', text }], source: { kind: 'user' } })]
    })
  }

  /** Hand steering input sent into the run to the model at its next step. */
  private async steer(run: Active, agent: Agent): Promise<void> {
    const { run_id: id, epoch } = run.assignment
    try {
      const { inputs } = await this.client.takeInputs(id, epoch, false, [...run.held])
      // Too late for the turn it was meant for: `execute` takes it again, for the next one.
      if (!this.drafts.has(agent)) return
      for (const message of this.admit(run, inputs)) agent.steer(message)
    } catch (error) {
      this.ctx.logger.warn(`TonoAgent run ${id}: taking steering input failed.`, error)
    }
  }

  /** Read a run's outcome from one of its runtime sessions, ignoring the `skip` events seeded from history. */
  private async readOutcome(id: string, skip: number): Promise<Outcome | undefined> {
    if (await this.client.statSession(id) === undefined) return undefined
    const { events } = await this.client.readEvents(id, skip)
    const result = outcome(events.map(event => JSON.parse(event) as SessionEvent))
    return result === undefined ? undefined : { ...result, session: id }
  }

  /** The conversation so far: every event of the runtime session that produced the previous done run. */
  private async readHistory(id: string | null | undefined): Promise<SessionEvent[]> {
    if (!id) return []
    const { events } = await this.client.readEvents(id, 0)
    return events.map(event => JSON.parse(event) as SessionEvent)
  }

  /**
   * L2 resume: the latest earlier attempt that got past the conversation history (`skip` events) is continued
   * instead of rerun. Its committed model steps and tool results are kept, its open turn is closed the way DSH
   * closes a crashed log, and the next message tells the model the true outcome of every interrupted tool call
   * that the run's ledger knows, so a side effect that did happen is not repeated. The server only lets the run
   * get here when no side-effect call has an unknown outcome.
   *
   * An attempt that ended its last turn is returned with that turn's outcome instead (`answered`).
   */
  private async resumable(run: Active, skip: number): Promise<Start | undefined> {
    const { assignment } = run
    for (const id of [...assignment.previous_runtime_sessions].reverse()) {
      if (await this.client.statSession(id) === undefined) continue
      const events = (await this.client.readEvents(id, 0)).events.map(event => JSON.parse(event) as SessionEvent)
      const own = events.slice(skip)
      const start = own.findLastIndex(event => event.type === 'turn/start')
      if (start < 0) continue
      const last = own.slice(start)
      // An outcome stands only while no later turn opened: input taken after it may have started one.
      const answered = last.some(event => event.type === 'turn/end') ? outcome(own) : undefined
      if (answered !== undefined) {
        return { events, base: { session: id, count: events.length }, answered: { ...answered, session: id } }
      }
      // Close the open turn the way DSH closes a crashed log, but give each closed call its ledger outcome when
      // there is one: an external tool's delivered result, or a gateway call that finished after the last flush.
      const closers: SessionEvent[] = []
      for (const closer of interruptedTurnClosers(events)) {
        closers.push(closer.type === 'tool/result' ? await this.withLedgerOutcome(assignment.run_id, closer) : closer)
      }
      // Calls the interrupted attempt itself recorded as unknown cannot be rewritten: tell the model their outcome.
      const unknown = events.slice(skip).flatMap(event =>
        event.type === 'tool/result' && (event.data.error?.code === TOOL_OUTCOME_UNKNOWN || event.data.error?.code === TOOL_NOT_STARTED)
          ? [event.data.message.toolCallId] : [])
      const facts: string[] = []
      for (const callId of new Set(unknown)) {
        const step = await this.client.toolStep(assignment.run_id, callId)
        if (step === undefined || step.status === 'started' || step.status === 'waiting') continue
        facts.push(`- ${step.tool} call ${callId} did ${step.status === 'done' ? 'complete' : 'fail'}; its result: ${shown(step.output)}`)
      }
      const note = assignment.resumed_after_wait === true ? WAIT_NOTE : RESUME_NOTE
      const continuation = facts.length === 0
        ? note
        : `${note}\n\nThe tool calls below were reported above as interrupted, but the task ledger recorded their real outcome:\n${facts.join('\n')}`
      this.ctx.logger.info(`TonoAgent run ${assignment.run_id} resumes attempt session ${id} at event ${events.length}.`)
      const unread = !last.some(event => event.type === 'step/start')
      return { events: [...events, ...closers], base: { session: id, count: events.length }, continuation, unread }
    }
    return undefined
  }

  /** Replace a synthetic "outcome unknown" result with the call's recorded outcome, if the ledger has one. */
  private async withLedgerOutcome(runId: string, closer: SessionEvent<'tool/result'>): Promise<SessionEvent> {
    const { message } = closer.data
    const step = await this.client.toolStep(runId, message.toolCallId)
    if (step === undefined || (step.status !== 'done' && step.status !== 'error')) return closer
    const failed = step.status === 'error'
    const { error: _unknown, ...data } = closer.data
    return {
      ...closer,
      data: {
        ...data,
        message: { ...message, isError: failed, content: [{ type: 'text', text: JSON.stringify(step.output) }] },
        ...(failed ? { error: { name: 'ToolError', code: 'TONO_AGENT_TOOL_ERROR' } } : {}),
      },
    }
  }

  /** Settle with the run's transcript: the events of `session` after the conversation history (`skip`). */
  private async settle(run: Active, result: Outcome, session?: string, skip = 0): Promise<void> {
    const { run_id: id, epoch } = run.assignment
    const body = result.text === null ? null : { text: result.text }
    let items: TranscriptItem[] | undefined
    const source = result.session ?? session
    if (source !== undefined) {
      try {
        items = transcript((await this.client.readEvents(source, skip)).events.map(event => JSON.parse(event) as SessionEvent))
      } catch (error) {
        this.ctx.logger.warn(`TonoAgent run ${id}: building its transcript failed.`, error)
      }
    }
    await run.emits
    await this.client.finish(id, epoch, result.status, body, result.error, result.session ?? null, [...run.held], items)
  }

  private async execute(run: Active): Promise<void> {
    const { assignment } = run
    // The history session belongs to a done run, so it no longer changes: every attempt of this run starts
    // from the same seed, and only events after it belong to this run.
    const seed = await this.readHistory(assignment.history_session)
    const previous = await this.resumable(run, seed.length)
    for (const event of previous?.events.slice(seed.length) ?? []) {
      if (event.type === 'agent/inbox/spliced') for (const { id } of event.data.inserted) run.held.add(id)
    }
    // A previous attempt may have committed its Turn before the lease was lost: deliver that result.
    if (previous?.answered !== undefined) {
      try {
        await this.settle(run, previous.answered, undefined, seed.length)
        return
      } catch (error) {
        // Input came after that turn, or was taken and never stored: go on from its session, with it as the next turns.
        if (!(error instanceof WorkerApiError && error.code === 'inputs_pending')) throw error
        this.ctx.logger.info(`TonoAgent run ${assignment.run_id} goes on from its stored answer with queued input.`)
      }
    }
    const start: Start = previous ?? {
      events: seed,
      base: assignment.history_session ? { session: assignment.history_session, count: seed.length } : undefined,
    }
    // Images the conversation already showed the model must be in this worker's store before the agent replays them.
    await this.restoreImages(assignment.run_id, start.events)
    // A fresh turn shows the run's images with its text; a resumed one already has them in its events.
    // Receipts of background tasks come first, in the same message, so they belong to this turn; then the app's
    // context for this turn, unless the conversation already holds the very same text.
    const notes: UserContent = (assignment.notes ?? []).map(text => ({ type: 'text', text }))
    const turnContext = assignment.input.context?.turn === undefined
      ? undefined
      : `${TURN_CONTEXT_PREFIX}\n${assignment.input.context.turn}`
    const context: UserContent = turnContext === undefined || lastTurnContext(start.events) === turnContext
      ? []
      : [{ type: 'text', text: turnContext }]
    // One that goes on from a stored answer opens with the input it takes.
    const opening: UserContent[] = previous === undefined
      ? [[...notes, ...context, { type: 'text', text: prompt(assignment) }, ...await this.admitImages(run)]]
      : previous.continuation === undefined ? [] : [[{ type: 'text', text: previous.continuation }]]
    const sessionId = SessionId(`tono-${assignment.run_id}-${assignment.attempt}`)
    // A run that asked for a model goes through the server's relay, which puts the run's model in the body and signs
    // the call for this run; every other run uses the worker's own provider.
    const relay = relayed(assignment.snapshot)
    const model = assignment.snapshot.model ?? this.options.model
    let listed: GatewayModel | undefined
    try {
      // A model the gateway serves only over the OpenAI protocol takes the gateway's own route.
      listed = relay ? undefined : await this.options.models?.route(assignment.snapshot.model)
    } catch (error) {
      this.ctx.logger.warn(`TonoAgent run ${assignment.run_id} names a model this worker cannot call.`, error)
      const code = error instanceof HarnessError ? error.code : 'WORKER_ERROR'
      return this.settle(run, { status: 'failed', text: null, error: code })
    }
    const route = relay
      ? { provider: RELAY_PROVIDER, model: RELAY_MODEL }
      : { provider: listed === undefined ? this.options.provider : GATEWAY_PROVIDER, model }
    // The agent's own effort wins over the worker's default.
    const chosen = assignment.snapshot.reasoning_effort
    const wanted = listed === undefined
      ? chosen ?? this.options.reasoningEffort
      : effortFor(listed, chosen, this.options.reasoningEffort)
    const effort = wanted === undefined ? undefined : ReasoningEffortId(wanted)
    const unbind = this.persistence.bind(sessionId, { runId: assignment.run_id, epoch: assignment.epoch, seed: start.base })
    const runSignal = new AbortController()
    const signal = AbortSignal.any([this.stop.signal, runSignal.signal])
    try {
      const handle = await this.ctx.agents.create({
        sessionId,
        ...(start.events.length > 0 ? { seed: start.events } : {}),
        agentOptions: { ...route, ...(effort === undefined ? {} : { reasoningEffort: effort }) },
        signal,
        setup: (agentCtx, agent) => {
          this.compose(agentCtx, run)
          const compaction: unknown = this.ctx.get('compaction')
          if (limitsSessions(compaction)) compaction.limitSession(agent.session, sessionLimits(assignment.snapshot, relay))
          // agentOptions only stand in until the session records a selection, and the seed carries the previous
          // run's: select this run's route explicitly (as the agent loop's configured start does), or a run after a
          // relayed one would call the relay without a model and a run asking for a model would silently skip it.
          // The relay's one alias stands for whatever model each run selected, so a previous relayed run's effort
          // belongs to another selection: only a worker route keeps the effort its session last used.
          const previous = agent.model.current()
          const keep = effort === undefined && !relay
            && previous?.provider === route.provider && previous.model === route.model
            ? previous.reasoningEffort
            : effort
          agent.model.select({ ...route, ...(keep === undefined ? {} : { reasoningEffort: keep }) })
        },
      })
      try {
        run.agent = handle.agent
        // The worker began to stop meanwhile: leave the run to another one.
        if (this.leasing.signal.aborted) return
        if (run.cancelled) handle.agent.cancel({ kind: 'user' })
        // A fresh turn keeps the agent's image window; a resumed one already made that decision.
        const window = assignment.snapshot.image_history
        if (window !== undefined && previous === undefined) {
          offloadBeyondWindow(handle.agent.session, window, assignment.input.images?.length ?? 0)
        }
        // Input the earlier attempt took and had not started is still queued in its session. It comes after the message
        // that continues the interrupted turn; an unread message is queued there too, and leaves nothing to continue.
        const queued = previous === undefined ? [] : handle.agent.inbox.splice('next-turn', 0, Infinity, [])
        // The messages of the next turns; none after a finish was refused for pending input, which is taken next.
        let messages: readonly UserMessage[] = previous?.unread === true && queued.length > 0
          ? queued
          : [...opening.map(content => createUserMessage({ content, source: { kind: 'user' } })), ...queued]
        for (;;) {
          if (messages.length > 0) await this.turn(run, handle.agent, messages)
          // A stopping worker stores nothing more, so what is stored may not be the turn's outcome.
          if (run.lost || this.closing) return
          // From the run's first event: before its next turn, an answered attempt's outcome is the inherited one.
          const settled = await this.readOutcome(sessionId, seed.length)
          const result = settled ?? { status: 'failed' as const, text: null, error: 'INTERRUPTED' }
          // Input queued into the run while it worked becomes its next turns; the run is done after the last one.
          if (result.status === 'done' && !run.cancelled) {
            const { inputs } = await this.client.takeInputs(assignment.run_id, assignment.epoch, true, [...run.held])
            messages = this.admit(run, inputs)
            if (messages.length > 0) continue
          }
          try {
            await this.settle(run, result, sessionId, seed.length)
          } catch (error) {
            // Input arrived between the take and the finish: run it too.
            if (error instanceof WorkerApiError && error.code === 'inputs_pending') {
              messages = []
              continue
            }
            throw error
          }
          return
        }
      } finally {
        await handle.dispose()
      }
    } catch (error) {
      if (run.lost || this.closing) return
      const code = error instanceof HarnessError ? error.code : 'WORKER_ERROR'
      this.ctx.logger.warn(`TonoAgent run ${assignment.run_id} raised.`, error)
      await this.settle(run, { status: 'failed', text: null, error: code }, sessionId, seed.length)
    } finally {
      runSignal.abort()
      unbind()
    }
  }

  /** Restrict the Agent to the run's runtime tools, add gateway proxies and the preset persona. */
  private compose(agentCtx: Context, run: Active): void {
    const { snapshot } = run.assignment
    agentCtx.tools.restrict({ allow: [...snapshot.runtime_tools] })
    for (const tool of snapshot.gateway_tools) this.registerGateway(agentCtx, run, tool)
    const prompts = (agentCtx as unknown as { systemPrompt?: PromptSections }).systemPrompt
    if (snapshot.persona.trim() !== '') {
      if (prompts === undefined) throw new Error('dsh-system-prompt is required for preset personas')
      agentCtx.effect(() => prompts.section({ name: 'tono-agent:persona', text: snapshot.persona, order: 5, interpolate: false }))
    }
    // The caller's stable context follows the persona. DSH sends a section once per conversation and later only
    // changed text, so an unchanged profile keeps the prompt prefix cached.
    const system = run.assignment.input.context?.system
    if (system !== undefined && system.trim() !== '') {
      if (prompts === undefined) throw new Error('dsh-system-prompt is required for run context')
      agentCtx.effect(() => prompts.section({ name: 'tono-agent:context', text: system, order: 6, interpolate: false,
        replacement: 'The app updated this context; it replaces the earlier version:' }))
    }
  }

  private registerGateway(agentCtx: Context, run: Active, tool: GatewayTool): void {
    const { run_id: runId, epoch } = run.assignment
    agentCtx.effect(() => agentCtx.tools.register(defineTool({
      name: tool.name,
      description: tool.description,
      parameters: parameterSpec(tool.parameters) as never,
      output: { schema: { type: 'string' }, render: (_args: object, text: string) => [{ type: 'text' as const, text }] },
      execute: async (args: unknown, exec) => {
        // Make the call itself durable before its effect: a resumed attempt then always sees every call the
        // ledger has, and can be told its real outcome.
        if (run.agent !== undefined) await this.ctx.sessions.flush(run.agent.session)
        run.inflight++
        let result: ToolCallResult
        try {
          result = await this.client.invokeTool(runId, epoch, exec.callId, tool.name, args, exec.signal, this.parkAfterMs)
          if (result.pending === true) result = await this.park(run, exec.callId, exec.signal)
        } finally {
          run.inflight--
        }
        if (result.suspended === true) {
          // An external tool: the server suspended the run and released its lease. Stop this attempt without
          // settling; once the caller delivers the result, any worker continues the run from here.
          run.lost = true
          run.agent?.cancel({ kind: 'hook', reason: 'TonoAgent run suspended for an external tool' })
          this.ctx.logger.info(`TonoAgent run ${runId} suspended on ${tool.name}.`)
          throw new HarnessError('waiting for the external tool result', 'TONO_AGENT_SUSPENDED')
        }
        const text = JSON.stringify(result.output)
        if (!result.ok) throw new HarnessError(text, 'TONO_AGENT_TOOL_ERROR')
        return text
      },
    })))
  }

  private get limits(): { maxLagMs: number; maxMemory: number; coolMemory: number } {
    const maxMemory = this.options.maxMemory ?? DEFAULT_MAX_MEMORY
    return { maxLagMs: this.options.maxLagMs ?? DEFAULT_MAX_LAG_MS, maxMemory, coolMemory: Math.min(0.95, maxMemory + 0.05) }
  }

  /** Wake the lease loop: a run ended or parked, or the worker stops. */
  private wake(): void {
    const waiter = this.waiter
    this.waiter = undefined
    if (waiter === undefined) this.woken = true
    else waiter()
  }

  /** Wait for a wake, or `ms` at most. A wake that came before the wait counts. */
  private changed(ms?: number): Promise<void> {
    if (this.woken) {
      this.woken = false
      return Promise.resolve()
    }
    return new Promise<void>((resolve) => {
      const timer = ms === undefined ? undefined : setTimeout(() => {
        this.waiter = undefined
        resolve()
      }, ms)
      this.waiter = () => {
        clearTimeout(timer)
        resolve()
      }
    })
  }

  /**
   * A load sample: when memory stays over the cooling threshold, suspend the run parked longest, one at a time and
   * at most every `COOL_EVERY_MS` (memory a suspended run gives back shows only after a while).
   */
  private onLoad(sample: LoadSample): void {
    this.tight = shouldCool(sample, this.limits) ? this.tight + 1 : 0
    if (this.closing || this.tight < COOL_AFTER_SAMPLES || Date.now() - this.cooledAt < COOL_EVERY_MS) return
    if (this.coolOldest()) this.cooledAt = Date.now()
  }

  /** Log when the worker starts or stops holding back on load. */
  private noteHolding(why: 'lag' | 'memory' | undefined, sample: LoadSample): void {
    if (why === this.holding) return
    const { lagMs, memory } = sample
    const load = `event loop held up ${Math.round(lagMs)} ms, memory ${Math.round(memory * 100)}%`
    if (why === undefined) this.ctx.logger.info(`TonoAgent worker takes runs again (${load}).`)
    else this.ctx.logger.warn(`TonoAgent worker stops taking runs: ${why} (${load}).`)
    this.holding = why
  }

  /**
   * Give memory back: suspend the run parked longest on its call. Calls already going cold, whose cold path failed
   * a moment ago, or whose run is gone are passed over. Returns whether one was picked.
   */
  private coolOldest(): boolean {
    const now = Date.now()
    let oldest: { run: Active; callId: string; since: number } | undefined
    for (const run of this.active.values()) {
      for (const [callId, waiter] of run.parked) {
        const skip = waiter.result !== undefined || waiter.cooling !== undefined || waiter.gone === true
          || (waiter.coldFailedAt !== undefined && now - waiter.coldFailedAt < COLD_RETRY_MS)
        if (skip || (oldest !== undefined && oldest.since <= waiter.since)) continue
        oldest = { run, callId, since: waiter.since }
      }
    }
    if (oldest === undefined) return false
    void this.goCold(oldest.run, oldest.callId, 'memory is short')
    return true
  }

  /** Runs that use a slot: active runs that are not parked. */
  private busy(): number {
    let busy = 0
    for (const run of this.active.values()) if (!isParked(run)) busy++
    return busy
  }

  /** What `park_after_ms` to send: undefined when parking is off. */
  private get parkAfterMs(): number | undefined {
    const after = this.options.parkAfterMs ?? DEFAULT_PARK_AFTER_MS
    return after > 0 ? after : undefined
  }

  /**
   * Park the run on a call the server answered `pending`: wait in memory, without a slot, for the result a
   * heartbeat brings. Too many parked runs, or too long a wait, takes the cold path instead.
   */
  private park(run: Active, callId: string, signal: AbortSignal): Promise<ToolCallResult> {
    const parked = [...this.active.values()].filter(isParked).length
    const max = this.options.maxParked ?? this.options.slots * DEFAULT_PARKED_PER_SLOT
    if (this.closing || (!isParked(run) && parked >= max)) return this.suspendOn(run, callId)
    return new Promise<ToolCallResult>((resolve, reject) => {
      const timer = setTimeout(() => { void this.goCold(run, callId, 'it waited too long') },
        (this.options.parkSecs ?? DEFAULT_PARK_SECS) * 1000)
      const abort = () => {
        waiter.release()
        reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'))
      }
      const waiter: Parked = {
        since: Date.now(),
        resolve,
        reject,
        release: () => {
          clearTimeout(timer)
          signal.removeEventListener('abort', abort)
          run.parked.delete(callId)
        },
      }
      if (signal.aborted) {
        abort()
        return
      }
      signal.addEventListener('abort', abort, { once: true })
      run.parked.set(callId, waiter)
      // The run no longer uses its slot: a run whose result waits goes on, or a new one is taken.
      this.admitReady()
      this.wake()
    })
  }

  /**
   * Hand held results to their runs while slots are free. A run that is not parked (it has other work in flight)
   * already holds its slot, so its result goes through at once.
   */
  private admitReady(): void {
    for (let head = this.ready[0]; head !== undefined; head = this.ready[0]) {
      const { run, callId } = head
      const waiter = run.parked.get(callId)
      if (waiter?.result !== undefined && isParked(run) && this.busy() >= this.options.slots) return
      this.ready.shift()
      if (waiter?.result === undefined) continue
      const { result } = waiter
      waiter.release()
      waiter.resolve(result)
    }
  }

  /** Suspend the run on a call it is parked on, handing the outcome to the call's waiter. Asked once per call. */
  private goCold(run: Active, callId: string, why: string): Promise<void> {
    const waiter = run.parked.get(callId)
    // A call whose result already arrived only waits for a slot.
    if (waiter === undefined || waiter.result !== undefined) return Promise.resolve()
    waiter.cooling ??= this.cool(run, callId, waiter, why).finally(() => { waiter.cooling = undefined })
    return waiter.cooling
  }

  private async cool(run: Active, callId: string, waiter: Parked, why: string): Promise<void> {
    this.ctx.logger.info(`TonoAgent run ${run.assignment.run_id} suspends on ${callId}: ${why}.`)
    let result: ToolCallResult
    try {
      result = await this.suspendOn(run, callId)
    } catch (error) {
      this.ctx.logger.warn(`TonoAgent run ${run.assignment.run_id} could not suspend on ${callId}.`, error)
      // The run is gone (lease lost, cancelled): the heartbeat ends it. Anything else is retried, or the run
      // would stay parked with nothing left to wake it.
      const gone = error instanceof WorkerApiError && (error.status === 404 || error.status === 409)
      if (gone) waiter.gone = true
      else waiter.coldFailedAt = Date.now()
      if (!gone && !this.stop.signal.aborted && run.parked.get(callId) === waiter) {
        setTimeout(() => { void this.goCold(run, callId, 'retrying') }, COLD_RETRY_MS).unref()
      }
      return
    }
    if (result.suspended === true) {
      // The attempt ends: every call the run waits on hears so.
      for (const other of [...run.parked.values()]) {
        other.release()
        other.resolve(result)
      }
      return
    }
    if (run.parked.get(callId) === waiter) {
      waiter.release()
      waiter.resolve(result)
    }
  }

  private suspendOn(run: Active, callId: string): Promise<ToolCallResult> {
    return this.client.suspendTool(run.assignment.run_id, run.assignment.epoch, callId)
  }

  /** The runtime's attachment store (`dsh-attachment-local` in the worker profile; the plugin injects it). */
  private get attachments(): AttachmentStore {
    return (this.ctx as unknown as { attachments: AttachmentStore }).attachments
  }

  /**
   * Admit the run's uploaded images into the runtime's store (it validates and normalizes them) and keep each
   * normalized object on the server, so that any worker can replay this conversation's images later.
   */
  private async admitImages(run: Active): Promise<ImageBlock[]> {
    const { run_id: runId, epoch, input } = run.assignment
    const blocks: ImageBlock[] = []
    for (const upload of input.images ?? []) {
      const { data, contentType } = await this.client.readUpload(runId, upload)
      const ref = await this.attachments.saveImage({ data, mediaType: sniffImage(data, contentType) })
      const stored = await this.attachments.readImage(ref)
      await this.client.writeAttachment(runId, epoch, sha256Of(ref), stored.data)
      blocks.push({ type: 'image', attachment: ref })
    }
    return blocks
  }

  /** Fetch from the server every image of `events` this worker's store does not have. */
  private async restoreImages(runId: string, events: readonly SessionEvent[]): Promise<void> {
    for (const ref of eventImages(events)) {
      const path = this.attachments.imageHostPath(ref)
      if (path === undefined || await stat(path).then(() => true, () => false)) continue
      const sha256 = sha256Of(ref)
      const data = await this.client.readAttachment(runId, sha256)
      if (data === undefined) {
        this.ctx.logger.warn(`TonoAgent run ${runId}: image ${sha256} of its conversation is not on the server.`)
        continue
      }
      if (createHash('sha256').update(data).digest('hex') !== sha256) {
        throw new HarnessError(`image ${sha256} from the server does not match its id`, 'TONO_AGENT_ATTACHMENT_CORRUPT')
      }
      // Publish atomically and read-only, as the store itself does; another run may be restoring the same object.
      await mkdir(dirname(path), { recursive: true, mode: 0o700 })
      const temporary = `${path}.${randomUUID()}.tmp`
      try {
        await writeFile(temporary, data, { mode: 0o400 })
        await chmod(temporary, 0o400)
        await rename(temporary, path)
      } finally {
        await unlink(temporary).catch(() => {})
      }
    }
  }

  private async turn(run: Active, agent: Agent, messages: readonly UserMessage[]): Promise<void> {
    const { assignment } = run
    const streaming = new Set(assignment.snapshot.gateway_tools.flatMap(tool => tool.stream_arguments === true ? [tool.name] : []))
    const draft: Draft = { text: '', reasoning: '', streaming, calls: new Map() }
    let published: { text: string; reasoning: string; tool: ToolDraft | undefined } = { text: '', reasoning: '', tool: undefined }
    const sameTool = (a: ToolDraft | undefined, b: ToolDraft | undefined): boolean =>
      a === b || (a !== undefined && b !== undefined && a.call_id === b.call_id && a.arguments === b.arguments)
    this.drafts.set(agent, draft)
    const watching = new AbortController()
    const stopped = new Promise<void>((resolve) => {
      watching.signal.addEventListener('abort', () => { resolve() }, { once: true })
    })
    const publishing = (async () => {
      while (!watching.signal.aborted) {
        if (draft.text === published.text && draft.reasoning === published.reasoning && sameTool(draft.tool, published.tool)) {
          // Nothing new: wait for the next text, and publish it as soon as it comes.
          await Promise.race([new Promise<void>((resolve) => { draft.changed = resolve }), stopped])
          draft.changed = undefined
          continue
        }
        // A copy: the call keeps growing while this publish is under way.
        const tool = draft.tool === undefined ? undefined : { ...draft.tool }
        const current = { text: draft.text, reasoning: draft.reasoning, tool }
        try {
          await this.client.draft(assignment.run_id, assignment.epoch, assignment.attempt, current.text, current.reasoning, tool)
          published = current
        } catch (error) {
          this.ctx.logger.debug('TonoAgent draft publish failed.', error)
        }
        const interval = Math.min(DRAFT_INTERVAL_MAX_MS,
          DRAFT_INTERVAL_MS + Math.floor((tool?.arguments.length ?? 0) / 1024) * TOOL_DRAFT_MS_PER_KIB)
        await delay(interval, undefined, { signal: watching.signal }).catch(() => {})
      }
    })()
    try {
      for (const message of messages) agent.followup(message)
      await agent.whenIdle()
      // From here on steering input is too late for this turn.
      this.drafts.delete(agent)
      await this.ctx.sessions.flush(agent.session)
    } finally {
      watching.abort()
      await publishing
      this.drafts.delete(agent)
    }
  }
}
