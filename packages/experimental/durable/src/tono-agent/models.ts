/**
 * The models the gateway (TonoGate) serves this worker. `GET <gateway>/v1/models` says, per model, which wire
 * protocols it is served over, its limits and the reasoning efforts it takes. Models served over Anthropic Messages
 * run on the worker's own provider, as before; the others run on a pi-ai route this module registers from the list,
 * so a model added to the gateway needs no worker configuration.
 * @module
 */
import { setTimeout as delay } from 'node:timers/promises'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type { PiAiModelProfile, PiAiProviderProfile } from '@deepseek-ai/dsh-llm-pi-ai'

/** Route key of the gateway's OpenAI-protocol models. */
export const GATEWAY_PROVIDER = 'tono-gate'
const REFRESH_MS = 60_000
/** A run naming an unknown model reads the list again, at most this often. */
const MISS_REFRESH_MS = 5_000
/** Waits between tries while no list was ever read: a worker that started before its gateway answered. */
const FIRST_LIST_WAITS_MS = [500, 1_500, 3_000, 5_000]
const TIMEOUT_MS = 3_000
const EFFORTS = ['off', 'low', 'high', 'max'] as const
type Effort = typeof EFFORTS[number]

/** One model of the gateway's list. */
export interface GatewayModel {
  readonly id: string
  readonly protocols: readonly string[]
  readonly contextWindow?: number
  readonly maxTokens?: number
  readonly images: boolean
  /** The efforts a run may ask for, each with the `reasoning_effort` to send; absent for a model that takes none. */
  readonly efforts?: Readonly<Partial<Record<Effort, string | null>>>
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function positive(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function effortsOf(value: unknown): GatewayModel['efforts'] {
  const declared = record(value)
  if (declared === undefined) return undefined
  const efforts: Partial<Record<Effort, string | null>> = {}
  for (const effort of EFFORTS) {
    const wire = declared[effort]
    if (typeof wire === 'string' && wire !== '') efforts[effort] = wire
    else if (wire === null && effort === 'off') efforts.off = null
  }
  // A model that only takes "off" does not reason.
  return Object.keys(efforts).some(effort => effort !== 'off') ? efforts : undefined
}

/**
 * Read the gateway's list. An entry without an id is skipped; one without protocols predates the field.
 * @param body - the JSON answer of `GET /v1/models`.
 * @returns the models by id.
 */
export function parseModels(body: unknown): Map<string, GatewayModel> {
  const data = record(body)?.data
  if (!Array.isArray(data)) throw new Error('the model list has no "data" array')
  const models = new Map<string, GatewayModel>()
  for (const row of data as readonly unknown[]) {
    const entry = record(row)
    if (typeof entry?.id !== 'string' || entry.id === '') continue
    const contextWindow = positive(entry.context_window)
    const maxTokens = positive(entry.max_output_tokens)
    const efforts = effortsOf(entry.reasoning_efforts)
    models.set(entry.id, {
      id: entry.id,
      protocols: Array.isArray(entry.protocols) ? entry.protocols.filter((p): p is string => typeof p === 'string') : [],
      images: Array.isArray(entry.input_modalities) && entry.input_modalities.includes('image'),
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(maxTokens === undefined ? {} : { maxTokens }),
      ...(efforts === undefined ? {} : { efforts }),
    })
  }
  return models
}

/** Whether the model needs the OpenAI-protocol route: one also served over Anthropic keeps the worker's provider. */
function openaiOnly(model: GatewayModel): boolean {
  return model.protocols.includes('openai') && !model.protocols.includes('anthropic')
}

/**
 * The effort a run sends to a listed model. The one its agent or caller chose stands, and the model call refuses one
 * the model does not take; the worker's default applies only when the model takes it. "off" needs nothing sent to a
 * model that does not reason.
 * @param model - the listed model the run uses.
 * @param chosen - the effort its agent or caller chose.
 * @param fallback - the worker's default effort.
 * @returns the effort to select, or undefined to send none.
 */
export function effortFor(model: GatewayModel, chosen: string | undefined, fallback: string | undefined): string | undefined {
  if (chosen === 'off' && model.efforts === undefined) return undefined
  if (chosen !== undefined) return chosen
  return fallback !== undefined && Object.hasOwn(model.efforts ?? {}, fallback) ? fallback : undefined
}

/**
 * The pi-ai route serving the OpenAI-only models of the list.
 * @param models - the gateway's list.
 * @param gateway - origin of the gateway.
 * @param apiKeyEnv - name of the environment variable holding the gateway key.
 * @returns the route, or undefined when the list has no such model.
 */
export function profileOf(models: ReadonlyMap<string, GatewayModel>, gateway: string, apiKeyEnv: string): PiAiProviderProfile | undefined {
  const served = [...models.values()].filter(openaiOnly)
  if (served.length === 0) return undefined
  return {
    displayName: 'TonoGate',
    apiKeyEnv,
    api: 'openai-completions',
    baseURL: `${gateway}/v1`,
    retryPolicy: { mode: 'normal', maxRetries: 2 },
    // The plain form of the protocol: Google's OpenAI-compatible endpoint refuses fields it does not know.
    compat: {
      maxTokensField: 'max_tokens',
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsUsageInStreaming: true,
      supportsReasoningEffort: true,
      thinkingFormat: 'openai',
    },
    // Of an unlisted size: small enough to compact in time on any current model.
    defaultContextWindow: 131_072,
    defaultMaxTokens: 32_768,
    models: served.map((model): PiAiModelProfile => ({
      id: model.id,
      input: model.images ? ['text', 'image'] : ['text'],
      reasoningEfforts: model.efforts === undefined ? false : { ...model.efforts },
      ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
      ...(model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens }),
    })),
  }
}

/** The part of a pi-ai route registration this module uses. */
interface Registration {
  (): void
  replace(profile: PiAiProviderProfile): void
}

/** What {@link GatewayModels} reads the list with and registers its route through. */
export interface GatewayModelsOptions {
  /** Origin of the gateway, without a trailing slash or `/v1`. */
  readonly url: string
  /** Name of the environment variable holding the worker's gateway key. */
  readonly apiKeyEnv: string
  readonly key: string
  readonly register: (provider: string, profile: PiAiProviderProfile) => Registration
  readonly warn: (message: string, error: unknown) => void
  readonly firstListWaitsMs?: readonly number[]
}

/** Keeps the gateway's list current and answers which route a run's model takes. */
export class GatewayModels {
  private models: ReadonlyMap<string, GatewayModel> = new Map()
  private registration: Registration | undefined
  private served = ''
  private loaded = false
  private refreshing: Promise<void> | undefined
  /** The last look for each model the list does not name. */
  private readonly looks = new Map<string, { at: number; done: Promise<void> }>()
  private readonly stop = new AbortController()

  constructor(private readonly options: GatewayModelsOptions) {}

  /** Read the list, then keep reading it. A gateway that does not answer yet is asked again later. */
  async start(): Promise<void> {
    await this.refresh()
    void this.loop()
  }

  /** Stop reading the list and withdraw the route. */
  close(): void {
    this.stop.abort()
    this.registration?.()
    this.registration = undefined
  }

  /**
   * The gateway route of a model, or undefined when the worker's own provider serves it. A model the list does not
   * name also goes to the worker's provider, whose gateway answers for it, and so does a run that names no model
   * (`null`): it has the worker's own model.
   * @param id - the model the run names.
   * @returns the listed model to call through the gateway route.
   */
  async route(id: string | null): Promise<GatewayModel | undefined> {
    if (id === null) return undefined
    if (!this.models.has(id)) await this.look(id)
    const model = this.models.get(id)
    if (model === undefined || model.protocols.length === 0 || model.protocols.includes('anthropic')) return undefined
    if (openaiOnly(model)) return model
    throw new HarnessError(`model ${id} is served only over ${model.protocols.join(', ')}, which this worker does not speak`,
      'MODEL_PROTOCOL_UNSUPPORTED')
  }

  /** Read the list again for a model it does not name: at once, since the server may have just seen it added. */
  private look(id: string): Promise<void> {
    const last = this.looks.get(id)
    if (last !== undefined && performance.now() - last.at < MISS_REFRESH_MS) return last.done
    const done = this.reread()
    this.looks.set(id, { at: performance.now(), done })
    return done
  }

  /** Without any list yet, try for a while: guessing the protocol would fail a run the gateway could have served. */
  private async reread(): Promise<void> {
    await this.refresh()
    for (const wait of this.options.firstListWaitsMs ?? FIRST_LIST_WAITS_MS) {
      if (this.loaded || this.stop.signal.aborted) return
      await delay(wait, undefined, { signal: this.stop.signal, ref: false }).catch(() => {})
      await this.refresh()
    }
  }

  /** Read the list now; concurrent callers share one request, and a failure keeps the last list. */
  refresh(): Promise<void> {
    this.refreshing ??= this.load()
      .catch((error: unknown) => {
        if (!this.stop.signal.aborted) this.options.warn('Reading the gateway\'s model list failed; keeping the last one.', error)
      })
      .finally(() => { this.refreshing = undefined })
    return this.refreshing
  }

  private async load(): Promise<void> {
    const response = await fetch(`${this.options.url}/v1/models`, {
      headers: { authorization: `Bearer ${this.options.key}` },
      redirect: 'error',
      signal: AbortSignal.any([this.stop.signal, AbortSignal.timeout(TIMEOUT_MS)]),
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error(`the gateway answered ${response.status}`)
    }
    const models = parseModels(await response.json())
    // The dev gateway currently lists ids only. Use the published Recap profile only for this listed model.
    const hydrogen = models.get('gemini-4-hydrogen')
    if (hydrogen && hydrogen.protocols.length === 0) {
      models.set(hydrogen.id, { ...hydrogen, protocols: ['openai'], contextWindow: 1048576, maxTokens: 65536,
        efforts: { low: 'low', high: 'high', max: 'max' } })
    }
    if (this.stop.signal.aborted) return
    this.publish(models)
    this.models = models
    this.loaded = true
  }

  /** Serve the list's OpenAI-only models; the route is touched only when they changed. */
  private publish(models: ReadonlyMap<string, GatewayModel>): void {
    const profile = profileOf(models, this.options.url, this.options.apiKeyEnv)
    const served = JSON.stringify(profile ?? null)
    if (served === this.served) return
    if (profile === undefined) {
      this.registration?.()
      this.registration = undefined
    } else if (this.registration === undefined) {
      this.registration = this.options.register(GATEWAY_PROVIDER, profile)
    } else {
      this.registration.replace(profile)
    }
    this.served = served
  }

  private async loop(): Promise<void> {
    try {
      for (;;) {
        await delay(REFRESH_MS, undefined, { signal: this.stop.signal, ref: false })
        await this.refresh()
      }
    } catch (_aborted) {
      // AbortError: refresh() reports its own failures, so only the wait that close() aborts throws.
    }
  }
}
