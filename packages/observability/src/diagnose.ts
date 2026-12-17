/**
 * `@kit/observability/diagnose`: an optional, server-only diagnosis of one grouped `kit.exception`
 * incident through `@kit/infer`. It sends bounded technical evidence and server-approved
 * location identifiers, never source, stacks, messages or user data, and returns an advisory
 * hypothesis. It never throws, logs, retries or acts on the answer.
 */
import {
  complete,
  configuredProfile,
  type InferConfig,
  InferError,
  type InferenceBinding,
  type InferFailureCode,
  type InferRequest,
  type InferResult,
} from '@kit/infer'
import { type Diagnosis, diagnosisPrompt, parseDiagnosis } from './diagnose-answer'
import {
  collectEvidence,
  type DiagnosableGroup,
  isRelease,
  type ReleaseSources,
  readReleaseSources,
  sourcesKey,
} from './diagnose-evidence'

export {
  DIAGNOSIS_CAUSES,
  DIAGNOSIS_CONFIDENCES,
  type Diagnosis,
  type DiagnosisCause,
  type DiagnosisConfidence,
  VERIFICATION_CHECKS,
  type VerificationCheck,
} from './diagnose-answer'
export {
  type DiagnosableGroup,
  type DiagnosisEvidence,
  MAX_CANDIDATES_PER_RELEASE,
  type ReleaseSources,
  type SourceCandidate,
} from './diagnose-evidence'

/** Largest accepted completion cap per call. */
export const MAX_DIAGNOSIS_OUTPUT_TOKENS = 1024
/** Largest accepted number of calls per diagnoser. */
export const MAX_DIAGNOSIS_CALLS = 100
const MAX_SOURCES = 256
const CHAT_FRAMING_TOKENS = 64

export interface IncidentDiagnosisOptions {
  /** Workers AI binding (`env.AI`). */
  binding: InferenceBinding
  /** Server-owned `@kit/infer` configuration. */
  infer: InferConfig
  /** Configured profile; it must have `collectLog: false`. */
  profile: string
  /** Completion cap sent as `max_tokens`. */
  maxOutputTokens: number
  /** Calls this diagnoser may make in its lifetime. */
  maxCalls: number
  /** Reported total tokens this diagnoser may spend in its lifetime. */
  maxTotalTokens: number
  /** Server-owned allowlist of release-specific code locations. */
  sources: readonly ReleaseSources[]
}

export type DiagnosisOutcome =
  /** Not configured: nothing is read or sent. */
  | { status: 'disabled' }
  /** The group is malformed, empty or did not see the release: no call. */
  | { status: 'no-evidence' }
  /** `local`: this diagnoser's bounds, no call. `gateway`: the route answered 429. */
  | { status: 'budget-refused'; by: 'local' | 'gateway' }
  /** The connector failed; `code` is its `InferError` code. */
  | { status: 'unavailable'; code: InferFailureCode }
  /** The answer broke the output contract or exceeded the call's token reservation. */
  | { status: 'rejected'; reason: 'malformed-output' | 'token-ceiling' }
  | { status: 'diagnosed'; advisory: true; release: string; diagnosis: Diagnosis; tokens: number }

export interface DiagnoseRequest {
  /** One release the group saw. Default: the newest release the group kept. */
  release?: string
}

export interface IncidentDiagnoser {
  /** Never rejects. Run it off the notification path, for example under `waitUntil`. */
  diagnose(group: DiagnosableGroup, request?: DiagnoseRequest): Promise<DiagnosisOutcome>
}

const DISABLED: IncidentDiagnoser = { diagnose: async () => ({ status: 'disabled' }) }

function isBound(value: unknown, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= max
}

/**
 * Returns a diagnoser, or a disabled one when `options` is `undefined`. Invalid options throw a
 * `TypeError` that names no value. Bounds are per diagnoser: create one per scheduled run or per
 * isolate; the gateway route owns the global budget.
 */
export function createIncidentDiagnoser(
  options: IncidentDiagnosisOptions | undefined,
): IncidentDiagnoser {
  if (options === undefined) return DISABLED
  const { binding, infer, profile, maxOutputTokens, maxCalls, maxTotalTokens, sources } = options
  if (typeof binding?.run !== 'function') throw new TypeError('diagnosis binding is invalid')
  let collectLog: boolean
  try {
    collectLog = configuredProfile(infer, profile).collectLog
  } catch {
    throw new TypeError('diagnosis profile is not configured')
  }
  if (collectLog) throw new TypeError('diagnosis profile must set collectLog: false')
  if (
    !(
      isBound(maxOutputTokens, MAX_DIAGNOSIS_OUTPUT_TOKENS) &&
      isBound(maxCalls, MAX_DIAGNOSIS_CALLS) &&
      isBound(maxTotalTokens, Number.MAX_SAFE_INTEGER)
    )
  ) {
    throw new TypeError('diagnosis bounds are invalid')
  }
  if (!Array.isArray(sources) || sources.length > MAX_SOURCES) {
    throw new TypeError('diagnosis sources are invalid')
  }
  const allowlist = new Map<string, ReleaseSources>()
  for (const entry of sources) {
    const valid = readReleaseSources(entry)
    const key = sourcesKey(valid, valid.release)
    if (allowlist.has(key)) throw new TypeError('diagnosis sources entry is duplicated')
    allowlist.set(key, valid)
  }
  // Freeze a copy so later edits to the caller's objects change nothing.
  const config: InferConfig = {
    gatewayId: infer.gatewayId,
    profiles: [{ name: profile, collectLog: false }],
  }

  let calls = 0
  let tokens = 0

  return {
    async diagnose(group, request) {
      const release = request?.release
      if (release !== undefined && !isRelease(release)) return { status: 'no-evidence' }
      const evidence = await collectEvidence(group, release, allowlist)
      if (!evidence) return { status: 'no-evidence' }
      const prompt = diagnosisPrompt(evidence)
      // The prompt is ASCII and an ASCII token spans at least one character, so this
      // reservation covers the prompt, the chat framing and the completion cap.
      const reserved = prompt.length + CHAT_FRAMING_TOKENS + maxOutputTokens
      if (calls >= maxCalls || tokens + reserved > maxTotalTokens) {
        return { status: 'budget-refused', by: 'local' }
      }
      calls += 1
      tokens += reserved
      const result = await call(binding, config, {
        profile,
        prompt,
        maxTokens: maxOutputTokens,
      })
      // Unknown spend on failure: the reservation stays charged.
      if ('status' in result) return result
      tokens += result.tokens - reserved
      if (result.tokens > reserved) return { status: 'rejected', reason: 'token-ceiling' }
      const diagnosis = parseDiagnosis(result.text, evidence)
      if (!diagnosis) return { status: 'rejected', reason: 'malformed-output' }
      return {
        status: 'diagnosed',
        advisory: true,
        release: evidence.release,
        diagnosis,
        tokens: result.tokens,
      }
    },
  }
}

async function call(
  binding: InferenceBinding,
  config: InferConfig,
  request: InferRequest,
): Promise<InferResult | DiagnosisOutcome> {
  try {
    return await complete(binding, config, request)
  } catch (err) {
    const code: InferFailureCode = err instanceof InferError ? err.code : 'GATEWAY_EXHAUSTED'
    return code === 'BUDGET_REFUSED'
      ? { status: 'budget-refused', by: 'gateway' }
      : { status: 'unavailable', code }
  }
}
