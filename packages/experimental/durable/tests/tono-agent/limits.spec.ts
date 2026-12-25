import { describe, expect, it } from 'vitest'
import { sessionLimits } from '../../src/tono-agent/limits.ts'

const model = { context_window_tokens: 1_000_000, max_output_tokens: 393_216 }

describe('tono-agent compaction limits', () => {
  it('leaves a run on the worker\'s own route to its model, within what the product chose', () => {
    expect(sessionLimits({}, false)).toEqual({})
    expect(sessionLimits({ compaction: { window_tokens: 200_000 } }, false)).toEqual({ windowCap: 200_000 })
    expect(sessionLimits({ compaction: { ratio: 0.5 } }, false)).toEqual({ thresholdRatio: 0.5 })
  })

  it('gives a relayed run its model\'s real window', () => {
    expect(sessionLimits({ model_limits: model }, true)).toEqual({ contextWindow: 1_000_000, outputTokens: 393_216 })
    expect(sessionLimits({ model_limits: model, compaction: { window_tokens: 200_000, ratio: 0.6 } }, true))
      .toEqual({ contextWindow: 1_000_000, outputTokens: 393_216, windowCap: 200_000, thresholdRatio: 0.6 })
  })

  it('keeps a relayed run without limits at the smallest window, whatever the product chose', () => {
    const unstated = { contextWindow: 131_072, outputTokens: 32_768, windowCap: 40_960 }
    expect(sessionLimits({}, true)).toEqual(unstated)
    expect(sessionLimits({ compaction: { window_tokens: 200_000 } }, true)).toEqual(unstated)
  })
})
