import { describe, expect, it } from 'vitest'
import type { Assignment, GatewayTool } from '../../src/tono-agent/client.ts'
import { prompt } from '../../src/tono-agent/worker.ts'

const loadFileTool: GatewayTool = {
  name: 'load_file',
  description: 'Copy an uploaded file into the sandbox.',
  parameters: { type: 'object', properties: { ref: { type: 'string' }, path: { type: 'string' } }, required: ['ref', 'path'] },
  replay: 'idempotent',
}

const recallTool: GatewayTool = {
  name: 'recall_memory',
  description: 'Recall account memory.',
  parameters: { type: 'object', properties: {} },
  replay: 'safe',
}

function makeAssignment(text: string, files: readonly string[] | undefined, gatewayTools: readonly GatewayTool[]): Assignment {
  return {
    run_id: 'run_1',
    epoch: 1,
    attempt: 1,
    tenant: 'tonolive',
    account: 'acc_1',
    session_id: 'ses_1',
    input: { text, ...(files === undefined ? {} : { files }) },
    snapshot: {
      preset: 'tono-resident',
      persona: '',
      model: null,
      runtime_tools: [],
      gateway_tools: gatewayTools,
    },
    previous_runtime_sessions: [],
    lease_ttl_secs: 30,
  }
}

describe('tono-agent worker prompt', () => {
  it('leaves the prompt untouched when no uploads are attached', () => {
    expect(prompt(makeAssignment('hello', undefined, []))).toBe('hello')
    expect(prompt(makeAssignment('hello', [], [loadFileTool]))).toBe('hello')
  })

  it('instructs the model to copy uploads with load_file when load_file is mounted', () => {
    expect(prompt(makeAssignment('analyze these', ['upl_1', 'upl_2'], [recallTool, loadFileTool]))).toBe(
      'analyze these\n\nAttached uploads (copy into the sandbox with load_file before reading): upl_1, upl_2',
    )
  })

  it('does not instruct the model to call load_file when the session has no load_file tool', () => {
    expect(prompt(makeAssignment('summarize file', ['upl_abc'], [recallTool]))).toBe(
      'summarize file\n\nAttached uploads (no sandbox load_file in this session; read via your mounted artifact/file tools or delegate to a background task): upl_abc',
    )
  })
})
