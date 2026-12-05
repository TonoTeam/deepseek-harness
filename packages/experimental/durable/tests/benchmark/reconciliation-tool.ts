/** Binds the fixed reconciliation workload to a single sandbox tool call. */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { runCubeCommand, type CubeToolDiagnostics, type CubeToolTrace } from './cube-tools.ts'

/** Register the reconciliation tool in a single benchmark Agent scope. */
export function attachReconciliationTool(ctx: Context, sandbox: string, python: string,
  trace: ((timing: CubeToolTrace) => void) | undefined, diagnostics: CubeToolDiagnostics): void {
  const delimiter = 'DSH_BENCHMARK_RECONCILIATION_PYTHON'
  if (python.split('\n').includes(delimiter)) throw new Error('Reconciliation script contains the shell delimiter')
  const script = `python3 - <<'${delimiter}'\n${python.trimEnd()}\n${delimiter}\n`
  ctx.tools.restrict({ allow: [] })
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'reconcile_order_payments',
    description: 'Inspect the uploaded orders and payments CSV headers, reconcile all rows by order ID, and verify both generated files. Returns the totals and the paths of the verified JSON summary and exceptions CSV.',
    parameters: {},
    output: {
      schema: { type: 'string' },
      render: (_args, text) => [{ type: 'text', text }],
    },
    execute: (_args, tool) => runCubeCommand({ sandbox, script, signal: tool.signal, tool: 'bash' }, trace, fetch, diagnostics),
  })))
}
