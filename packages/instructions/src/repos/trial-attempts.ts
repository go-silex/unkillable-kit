import {
  complete,
  type InferConfig,
  InferError,
  type InferenceBinding,
  type InferFailureCode,
  type InferRequest,
  type InferResult,
} from '@kit/infer'
import type { InstructionAutomationDefinition } from '../definitions'
import type { InstructionTrialFailure } from '../types'

/** The App's verdict on one output; `null` when its validator threw or answered another shape. */
export type AttemptVerdict<P> =
  { readonly valid: true; readonly preview: P } | { readonly valid: false }

/** What a trial's finish records, and the preview of a success. */
export type TrialFinish<P> = { readonly attempts: number; readonly tokens: number } & (
  | { readonly outcome: 'succeeded'; readonly preview: P }
  | { readonly outcome: 'failed'; readonly failure: InstructionTrialFailure }
)

/**
 * Failures after which the next attempt may start (ADR-0032 D5 step 5). `MALFORMED_ANSWER` is
 * not one: the gateway answered, and the usage it may have reported never reaches the Kit, so no
 * later attempt may record success over it.
 */
const RETRIED: Partial<Record<InferFailureCode, true>> = {
  TIMEOUT: true,
  GATEWAY_EXHAUSTED: true,
}

/** One call: its result, a failure after which the next attempt may start, or one that ends. */
async function call(
  ai: InferenceBinding,
  config: InferConfig,
  request: InferRequest,
): Promise<{ result: InferResult } | { retry: true } | { end: InstructionTrialFailure }> {
  try {
    return { result: await complete(ai, config, request) }
  } catch (error) {
    if (!(error instanceof InferError)) throw error
    if (error.code === 'BUDGET_REFUSED') return { end: 'budget-refused' }
    return RETRIED[error.code] ? { retry: true } : { end: 'inference-failed' }
  }
}

/**
 * Bounded attempts through the definition's Profile only (ADR-0032 D5 steps 4 and 5): at most
 * `attempts` calls, each capped at the smaller of `outputTokens` and the remaining total, and
 * reported usage checked after each. Errors other than `InferError` propagate.
 */
export async function attemptTrial<P>(
  ai: InferenceBinding,
  config: InferConfig,
  inference: InstructionAutomationDefinition['inference'],
  prompt: string,
  check: (output: string) => Promise<AttemptVerdict<P> | null>,
): Promise<TrialFinish<P>> {
  const { profile, attempts: maxAttempts, outputTokens, totalTokens } = inference
  let attempts = 0
  let tokens = 0
  let failure: InstructionTrialFailure = 'inference-failed'
  const failed = (failure: InstructionTrialFailure): TrialFinish<P> => ({
    outcome: 'failed',
    failure,
    attempts,
    tokens,
  })
  while (attempts < maxAttempts && tokens < totalTokens) {
    attempts += 1
    const maxTokens = Math.min(outputTokens, totalTokens - tokens)
    const called = await call(ai, config, { profile, prompt, maxTokens })
    if ('end' in called) return failed(called.end)
    if ('retry' in called) {
      failure = 'inference-failed'
      continue
    }
    tokens += called.result.tokens
    // Over the ceiling, the output is discarded unread.
    if (tokens > totalTokens) return failed('ceiling-exceeded')
    const verdict = await check(called.result.text)
    if (verdict === null) return failed('validator-error')
    if (verdict.valid) return { outcome: 'succeeded', preview: verdict.preview, attempts, tokens }
    failure = 'output-invalid'
  }
  return failed(failure)
}
