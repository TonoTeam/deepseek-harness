import { createServer, type IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { createUserMessage, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import * as PiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { effortFor, GATEWAY_PROVIDER, GatewayModels, parseModels, profileOf } from '../../src/tono-agent/models.ts'

const FLASH = { id: 'deepseek-flash', protocols: ['anthropic', 'openai'], context_window: 131072, max_output_tokens: 32768 }
const GEMINI = { id: 'gemini-4-hydrogen', protocols: ['openai'], context_window: 1048576, max_output_tokens: 65536,
  input_modalities: ['text', 'image'], reasoning_efforts: { low: 'low', high: 'high', max: 'high' } }

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
  vi.unstubAllEnvs()
})

interface Call { path: string; headers: IncomingHttpHeaders; body: Record<string, unknown> }

/** A gateway serving `list` and one short answer per chat completion. */
async function gateway(list: { data: unknown[]; status?: number }) {
  const calls: Call[] = []
  const server = createServer((request, response) => {
    let text = ''
    request.on('data', (chunk: Buffer) => { text += chunk.toString() })
    request.on('end', () => {
      const path = request.url ?? ''
      calls.push({ path, headers: request.headers, body: text === '' ? {} : JSON.parse(text) as Record<string, unknown> })
      if (path === '/v1/models') {
        response.writeHead(list.status ?? 200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ object: 'list', data: list.data }))
        return
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      for (const event of [
        { choices: [{ index: 0, delta: { role: 'assistant', content: 'minutes' }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 1 } },
      ]) response.write(`data: ${JSON.stringify(event)}\n\n`)
      response.end('data: [DONE]\n\n')
    })
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  cleanups.push(() => new Promise<void>((resolve) => { server.close(() => { resolve() }); server.closeAllConnections() }))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { url, calls, listings: () => calls.filter(call => call.path === '/v1/models').length,
    chats: () => calls.filter(call => call.path === '/v1/chat/completions') }
}

async function mounted(url: string) {
  vi.stubEnv('GATE_KEY', 'fixture-key')
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(PiAi, { providers: {} })
  const warnings: string[] = []
  const models = new GatewayModels({ url, apiKeyEnv: 'GATE_KEY', key: 'fixture-key',
    register: (provider, profile) => ctx.piAiProviders.register(provider, profile),
    warn: (message) => { warnings.push(message) }, firstListWaitsMs: [20, 20] })
  cleanups.push(() => { models.close() })
  await models.start()
  return { ctx, models, warnings }
}

async function ask(ctx: Context, model: string, effort?: string): Promise<string> {
  let text = ''
  for await (const chunk of ctx.llm.stream({ provider: GATEWAY_PROVIDER, model, messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Summarize the meeting' }] })],
    ...(effort === undefined ? {} : { reasoningEffort: ReasoningEffortId(effort) }) })) {
    if (chunk.type === 'text-delta') text += chunk.text
    if (chunk.type === 'finish' && chunk.reason.kind === 'error') throw new Error(chunk.reason.failure.message)
  }
  return text
}

describe('the gateway model list', () => {
  it('reads limits, protocols and efforts, and skips what it cannot read', () => {
    const models = parseModels({ data: [GEMINI, { id: '' }, 'noise', { id: 'old', context_window: -1, reasoning_efforts: { off: null } }] })
    expect([...models.keys()]).toEqual(['gemini-4-hydrogen', 'old'])
    expect(models.get('gemini-4-hydrogen')).toEqual({ id: 'gemini-4-hydrogen', protocols: ['openai'], images: true,
      contextWindow: 1048576, maxTokens: 65536, efforts: { low: 'low', high: 'high', max: 'high' } })
    expect(models.get('old')).toEqual({ id: 'old', protocols: [], images: false })
    expect(() => parseModels({ error: 'no' })).toThrow('no "data" array')
  })

  it('builds a route only for models without the Anthropic protocol', () => {
    const profile = profileOf(parseModels({ data: [FLASH, GEMINI] }), 'http://gate', 'GATE_KEY')
    expect(profile?.models?.map(model => model.id)).toEqual(['gemini-4-hydrogen'])
    expect(profile?.baseURL).toBe('http://gate/v1')
    expect(profileOf(parseModels({ data: [FLASH] }), 'http://gate', 'GATE_KEY')).toBeUndefined()
  })

  it('keeps a chosen effort and gives the worker default only to a model that takes it', () => {
    const [gemini, plain] = [...parseModels({ data: [GEMINI, { id: 'plain', protocols: ['openai'] }] }).values()]
    expect(effortFor(gemini!, 'high', 'off')).toBe('high')
    expect(effortFor(gemini!, 'off', 'low')).toBe('off')
    expect(effortFor(gemini!, undefined, 'off')).toBeUndefined()
    expect(effortFor(gemini!, undefined, 'low')).toBe('low')
    expect(effortFor(plain!, 'off', undefined)).toBeUndefined()
    expect(effortFor(plain!, 'high', undefined)).toBe('high')
  })
})

describe('gateway routes', () => {
  it('sends an OpenAI-only model to the gateway in plain chat completions form', async () => {
    const gate = await gateway({ data: [FLASH, GEMINI] })
    const { ctx, models } = await mounted(gate.url)
    expect(await models.route('deepseek-flash')).toBeUndefined()
    expect((await models.route('gemini-4-hydrogen'))?.id).toBe('gemini-4-hydrogen')

    expect(await ask(ctx, 'gemini-4-hydrogen', 'max')).toBe('minutes')
    const [chat] = gate.chats()
    expect(chat?.headers.authorization).toBe('Bearer fixture-key')
    expect(chat?.body).toMatchObject({ model: 'gemini-4-hydrogen', stream: true, reasoning_effort: 'high', max_tokens: 65536 })
    expect(Object.keys(chat!.body).toSorted()).toEqual(['max_tokens', 'messages', 'model', 'reasoning_effort', 'stream', 'stream_options'])
    await expect(ask(ctx, 'gemini-4-hydrogen', 'off')).rejects.toThrow('does not support reasoning effort "off"')
    expect(gate.chats()).toHaveLength(1)
  })

  it('routes a listed Hydrogen id until the gateway supplies its own protocol', async () => {
    const list: { data: unknown[] } = { data: [{ id: GEMINI.id }, { id: FLASH.id }] }
    const gate = await gateway(list)
    const { ctx, models } = await mounted(gate.url)
    expect(await models.route(FLASH.id)).toBeUndefined()
    expect(await models.route(GEMINI.id)).toMatchObject({ contextWindow: 1048576, maxTokens: 65536 })
    expect(await ask(ctx, GEMINI.id, 'high')).toBe('minutes')
    expect(gate.chats()[0]?.body).toMatchObject({ model: GEMINI.id, reasoning_effort: 'high' })

    list.data = [{ id: GEMINI.id, protocols: ['anthropic'] }]
    await models.refresh()
    expect(await models.route(GEMINI.id)).toBeUndefined()
    expect(ctx.llm.listProviders()).toEqual([])
  })

  it('serves a model added to the gateway later, and drops one it no longer lists', async () => {
    const list: { data: unknown[] } = { data: [FLASH] }
    const gate = await gateway(list)
    const { ctx, models } = await mounted(gate.url)
    expect(ctx.llm.listProviders()).toEqual([])
    list.data = [FLASH, GEMINI]
    await models.refresh()
    expect(await ask(ctx, 'gemini-4-hydrogen')).toBe('minutes')
    list.data = [FLASH]
    await models.refresh()
    expect(ctx.llm.listProviders()).toEqual([])
    expect(await models.route('gemini-4-hydrogen')).toBeUndefined()
  })

  it('keeps the last list while the gateway fails, and starts without one', async () => {
    const list: { data: unknown[]; status?: number } = { data: [GEMINI] }
    const gate = await gateway(list)
    const { models, warnings } = await mounted(gate.url)
    list.status = 503
    await models.refresh()
    expect(warnings).toHaveLength(1)
    expect((await models.route('gemini-4-hydrogen'))?.id).toBe('gemini-4-hydrogen')

    const down = await mounted('http://127.0.0.1:9')
    expect(down.warnings).toHaveLength(1)
    // A run that names no model neither needs the list nor waits for it.
    expect(await down.models.route(null)).toBeUndefined()
    expect(down.warnings).toHaveLength(1)
    expect(await down.models.route('gemini-4-hydrogen')).toBeUndefined()
  })

  it('waits for the first list instead of guessing how a model is served', async () => {
    // Down when the worker starts and when the run arrives, back on the next try.
    const gate = await gateway({ data: [GEMINI], get status() { return gate.listings() <= 2 ? 503 : 200 } })
    const { ctx, models } = await mounted(gate.url)
    expect((await models.route('gemini-4-hydrogen'))?.id).toBe('gemini-4-hydrogen')
    expect(gate.listings()).toBe(3)
    expect(await ask(ctx, 'gemini-4-hydrogen')).toBe('minutes')
  })

  it('finds a model added since the last read at once', async () => {
    const list: { data: unknown[] } = { data: [FLASH] }
    const gate = await gateway(list)
    const { models } = await mounted(gate.url)
    expect(await models.route('other')).toBeUndefined()
    list.data = [FLASH, GEMINI]
    expect((await models.route('gemini-4-hydrogen'))?.id).toBe('gemini-4-hydrogen')
  })

  it('shares one request between runs that name an unknown model, and does not ask again at once', async () => {
    const gate = await gateway({ data: [GEMINI] })
    const { models } = await mounted(gate.url)
    await Promise.all([models.route('new-model'), models.route('new-model')])
    await models.route('new-model')
    expect(gate.listings()).toBe(2)
    vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 6_000)
    cleanups.push(() => { vi.restoreAllMocks() })
    await Promise.all([models.route('new-model'), models.route('new-model')])
    expect(gate.listings()).toBe(3)
  })

  it('refuses a model served over neither protocol by name', async () => {
    const gate = await gateway({ data: [{ id: 'native', protocols: ['gemini'] }] })
    const { models } = await mounted(gate.url)
    await expect(models.route('native')).rejects.toMatchObject({ code: 'MODEL_PROTOCOL_UNSUPPORTED' })
  })
})
