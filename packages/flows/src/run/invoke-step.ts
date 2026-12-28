/** Invoke dispatch. In-step D1 RMW; step return stays small (no tool text). */

import { BindingUnresolvedError, bindingTaskIds, resolveWholeBindings } from '../bindings'
import { type ReceiptBundle, type TaskReceipt, withTask } from '../receipts'
import type { RunnerView } from '../snapshot'
import { DriveNonRetryableError } from './errors'
import {
  commitReceipts,
  commitStarted,
  type DriveStep,
  enterEffect,
  failTask,
  type InvokePort,
  noRetry,
  redactReceiptOutput,
  type StepReceiptCtx,
  writeTaskReceipt,
} from './step-io'

type StepResult = { outcome: 'ok' } | { outcome: 'fail'; errorCode: string }

/** Kit retry only when the sealed effect is `'read'`; missing / write / unknown → limit 0 (Roxabi/roxabi-boilerplate-cf#234). */
function invokeRetries(view: RunnerView, tool: string): { retries: { limit: number } } {
  return { retries: { limit: view.toolEffects?.[tool] === 'read' ? 3 : 0 } }
}

function denyCode(
  view: RunnerView,
  tool: string,
  hasTool?: (name: string) => boolean,
): string | null {
  if (!view.executionTools.includes(tool)) return 'TOOL_NOT_IN_EXECUTION_TOOLS'
  if (hasTool && !hasTool(tool)) return 'UNKNOWN_TOOL'
  return null
}

/** Resolve bindings from the in-memory bundle (no extra D1 load). Fail before `started`. */
function resolveArgsFromBundle(
  args: Record<string, unknown> | undefined,
  bundle: ReceiptBundle,
):
  | { ok: true; args: Record<string, unknown> | undefined }
  | { ok: false; errorCode: 'BINDING_UNRESOLVED' } {
  if (bindingTaskIds(args).length === 0) return { ok: true, args }
  try {
    const outputs = new Map<string, string | undefined>()
    for (const [id, rec] of Object.entries(bundle.tasks)) outputs.set(id, rec.output)
    return { ok: true, args: resolveWholeBindings(args, outputs) }
  } catch (err) {
    if (err instanceof BindingUnresolvedError) return { ok: false, errorCode: 'BINDING_UNRESOLVED' }
    throw err
  }
}

/** Stable code stamped on a sealed-read port throw. Raw tool text must not cross step.do. */
const PORT_RETRY_CODE = 'INVOKE_FAILED'

function sealedReadPortError(): Error {
  const error = new Error(PORT_RETRY_CODE)
  error.name = PORT_RETRY_CODE
  return error
}

/**
 * step.do rethrows a plain Error. In-process, name and message stay.
 * After Workers RPC, name is Error and message is `INVOKE_FAILED: INVOKE_FAILED`.
 */
function isSealedReadPortFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  if (error.name === PORT_RETRY_CODE && error.message === PORT_RETRY_CODE) return true
  return error.name === 'Error' && error.message === `${PORT_RETRY_CODE}: ${PORT_RETRY_CODE}`
}

async function callTool(input: {
  invoke: InvokePort
  isSensitive?: (name: string) => boolean
  taskId: string
  tool: string
  args?: Record<string, unknown>
  /** When true, port throws reach step.do so CF can retry (Roxabi/roxabi-boilerplate-cf#234). */
  rethrowPortThrows?: boolean
}): Promise<TaskReceipt> {
  const { invoke, isSensitive, taskId, tool, args, rethrowPortThrows } = input
  try {
    const out = await invoke({ taskId, tool, args })
    const raw = typeof out.output === 'string' ? out.output : undefined
    const output = redactReceiptOutput(raw, isSensitive?.(tool) === true)
    return { taskId, outcome: 'ok', output }
  } catch {
    if (rethrowPortThrows) throw sealedReadPortError()
    return { taskId, outcome: 'fail', errorCode: 'INVOKE_FAILED' }
  }
}

async function invokeFresh(input: {
  invoke: InvokePort
  hasTool?: (name: string) => boolean
  isSensitive?: (name: string) => boolean
  view: RunnerView
  taskId: string
  tool: string
  args?: Record<string, unknown>
  io: StepReceiptCtx
  bundle: ReceiptBundle
  rethrowPortThrows?: boolean
  alreadyStarted?: boolean
}): Promise<StepResult> {
  const {
    invoke,
    hasTool,
    isSensitive,
    view,
    taskId,
    tool,
    args,
    io,
    bundle,
    rethrowPortThrows,
    alreadyStarted,
  } = input
  const denied = denyCode(view, tool, hasTool)
  if (denied) return failTask(io, bundle, taskId, denied)
  const resolved = resolveArgsFromBundle(args, bundle)
  if (!resolved.ok) return failTask(io, bundle, taskId, resolved.errorCode)
  if (!alreadyStarted) await commitStarted(io, bundle, taskId)
  const rec = await callTool({
    invoke,
    isSensitive,
    taskId,
    tool,
    args: resolved.args,
    rethrowPortThrows,
  })
  await commitReceipts(io, {
    status: 'running',
    bundle: withTask(bundle, rec),
    errorCode: null,
  })
  return rec.outcome === 'ok'
    ? { outcome: 'ok' }
    : { outcome: 'fail', errorCode: rec.errorCode ?? 'INVOKE_FAILED' }
}

async function runInvokeEffect(input: {
  invoke: InvokePort
  hasTool?: (name: string) => boolean
  isSensitive?: (name: string) => boolean
  view: RunnerView
  taskId: string
  tool: string
  args?: Record<string, unknown>
  io: StepReceiptCtx
  rethrowPortThrows?: boolean
}): Promise<StepResult> {
  const { taskId, io, rethrowPortThrows } = input
  const statusRow = await io.load(io.db, io.ids.runId, io.ids.orgId)
  if (statusRow?.status === 'cancelled') throw new DriveNonRetryableError('cancelled')
  const entry = await enterEffect(io, taskId, { resumeStarted: rethrowPortThrows === true })
  if (entry.kind === 'lost') return { outcome: 'fail', errorCode: 'RECEIPT_LOST' }
  if (entry.kind === 'waiting') return { outcome: 'fail', errorCode: 'WAITING_NOT_SUPPORTED' }
  if (entry.kind === 'done') {
    return entry.outcome === 'ok'
      ? { outcome: 'ok' }
      : { outcome: 'fail', errorCode: entry.errorCode ?? 'INVOKE_FAILED' }
  }
  return invokeFresh({
    ...input,
    bundle: entry.bundle,
    alreadyStarted: entry.alreadyStarted === true,
  })
}

export async function runInvokeStep(input: {
  step: DriveStep
  invoke: InvokePort
  hasTool?: (name: string) => boolean
  /** Live Worker registry: sensitiveOutput tools → marker at D1 write (Roxabi/roxabi-boilerplate-cf#231). */
  isSensitive?: (name: string) => boolean
  view: RunnerView
  taskId: string
  tool: string
  args?: Record<string, unknown>
  io: StepReceiptCtx
}): Promise<void> {
  const { step, invoke, hasTool, isSensitive, view, taskId, tool, args, io } = input
  const retries = invokeRetries(view, tool)
  // Port throws must reach step.do so CF can retry; catch-converting first kills limit 3.
  const rethrowPortThrows = retries.retries.limit > 0
  try {
    await step(
      `invoke:${taskId}`,
      () =>
        runInvokeEffect({
          invoke,
          hasTool,
          isSensitive,
          view,
          taskId,
          tool,
          args,
          io,
          rethrowPortThrows,
        }),
      retries,
    )
  } catch (err) {
    // Only a sealed-read port throw, including after step.do reconstruction. Persist/load must surface.
    if (!isSealedReadPortFailure(err)) throw err
    await step(
      `invoke:${taskId}:failed`,
      async (): Promise<StepResult> => {
        await writeTaskReceipt(io, { taskId, outcome: 'fail', errorCode: 'INVOKE_FAILED' })
        return { outcome: 'fail', errorCode: 'INVOKE_FAILED' }
      },
      noRetry,
    )
  }
}
