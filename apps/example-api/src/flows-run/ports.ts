import type { InferPort, InvokePort } from '@kit/flows/run'

/** Dogfood invoke (echo). inferMock is the driver test double; the workflow uses gatewayInferPort. */

/**
 * Echo port. Binding resolution (Roxabi/roxabi-boilerplate-cf#232) runs in `driveFlowRun` → `runInvokeStep`
 * via `resolveWholeBindings` before this port is called — do not re-resolve
 * or read env here.
 */
export const invokeEcho: InvokePort = async (task) => {
  if (task.tool !== 'echo') throw new Error('UNKNOWN_TOOL')
  const text = typeof task.args?.text === 'string' ? task.args.text : ''
  return { output: text.slice(0, 4096) }
}

/** InferPort test-double for driver tests. The live port is gatewayInferPort. */
export const inferMock: InferPort = async () => {
  return { text: 'ok', tokens: 1 }
}
