import { INTERPRET_STUCK_CODES } from './interpret'

/**
 * Codes written to `flow_runs.error_code` by the runner and the workflow bind.
 * The head is the interpret stuck codes; the rest are runner-only.
 */
export const FLOW_RUN_ERROR_CODES = [
  ...INTERPRET_STUCK_CODES,
  'RUNNER_VIEW_INVALID',
  'ORG_MISMATCH',
  'RECEIPTS_INVALID',
  'APPROVAL_REJECTED',
  'APPROVAL_TIMEOUT',
  'APPROVAL_UNSUPPORTED',
  'WORKFLOW_CREATE_FAILED',
  'INVOKE_FAILED',
  'INFER_FAILED',
  'TOKEN_CEILING',
  'UNKNOWN_TOOL',
  'TOOL_NOT_IN_EXECUTION_TOOLS',
  'BINDING_UNRESOLVED',
] as const

export type FlowRunErrorCode = (typeof FLOW_RUN_ERROR_CODES)[number]
