export const INFER_FAILURE_CODES = [
  'PROFILE_UNKNOWN',
  'CONFIG_INVALID',
  'GATEWAY_EXHAUSTED',
  'BUDGET_REFUSED',
  'TIMEOUT',
  'MALFORMED_ANSWER',
] as const

export type InferFailureCode = (typeof INFER_FAILURE_CODES)[number]

/** Message is the code. No prompt, body, header or gateway id. */
export class InferError extends Error {
  readonly code: InferFailureCode

  constructor(code: InferFailureCode) {
    super(code)
    this.name = 'InferError'
    this.code = code
  }
}

/** One server-configured name. The route is `dynamic/<name>`. */
export type InferProfile = {
  readonly name: string
  readonly collectLog: boolean
}

export type InferConfig = {
  readonly gatewayId: string
  readonly profiles: readonly InferProfile[]
}

export type InferRequest = {
  readonly profile: string
  readonly prompt: string
  readonly maxTokens?: number
}

export type InferResult = {
  readonly text: string
  readonly tokens: number
  /** True only when the gateway reports `cf-aig-step` as an integer greater than 0. */
  readonly fallback: boolean
}

export type InferenceRunInputs = {
  readonly messages: readonly { readonly role: 'user'; readonly content: string }[]
  readonly max_tokens?: number
}

export type InferenceRunOptions = {
  readonly gateway: { readonly id: string; readonly collectLog: boolean }
  readonly returnRawResponse: true
}

/** Structural subset of the Workers AI binding. Apps inject `env.AI`. */
export type InferenceBinding = {
  run(model: string, inputs: InferenceRunInputs, options: InferenceRunOptions): Promise<Response>
}

const ROUTE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/

/** A single dynamic-route or gateway-id segment. Rejects `/`, `.` and spaces. */
export function isRouteSegment(value: string): boolean {
  return ROUTE_SEGMENT.test(value)
}
