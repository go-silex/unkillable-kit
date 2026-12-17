/**
 * The fixed diagnosis prompt and the strict validation of the model's answer. The prompt holds
 * only server text and validated evidence tokens. The answer holds closed values only: a cause,
 * a confidence, a check and a location from the evidence. The server words the hypothesis and
 * the verification step itself, so no model-written text reaches the caller.
 */
import * as z from 'zod'
import type { DiagnosisEvidence, SourceCandidate } from './diagnose-evidence'

export const DIAGNOSIS_CONFIDENCES = ['low', 'medium', 'high'] as const

export type DiagnosisConfidence = (typeof DIAGNOSIS_CONFIDENCES)[number]

/** Likely causes the model may choose; the server words each hypothesis from evidence tokens. */
export const DIAGNOSIS_CAUSES = [
  'browser-compatibility',
  'configuration',
  'dependency-failure',
  'release-change',
  'resource-limit',
  'unexpected-input',
] as const

export type DiagnosisCause = (typeof DIAGNOSIS_CAUSES)[number]

/** Manual checks the model may choose; the server words each step from evidence tokens. */
export const VERIFICATION_CHECKS = [
  'compare-releases',
  'correlate-rollout',
  'inspect-location',
  'reproduce-error-type',
] as const

export type VerificationCheck = (typeof VERIFICATION_CHECKS)[number]

/** Advisory only: nothing in it is executed, fetched or applied, and no text comes from the model. */
export interface Diagnosis {
  hypothesis: { cause: DiagnosisCause; statement: string }
  confidence: DiagnosisConfidence
  verification: { check: VerificationCheck; step: string }
  /** A supplied candidate whose fingerprint matches the group, or `null`. */
  location: SourceCandidate | null
}

const quoted = (values: readonly string[]) => values.map((value) => `"${value}"`).join('|')

const INSTRUCTIONS = [
  'You assist an operator investigating a grouped application exception.',
  'The evidence below is technical metadata only. It holds no message, stack, source or user data.',
  'Reply with exactly one JSON object and nothing else:',
  `{"cause": ${quoted(DIAGNOSIS_CAUSES)}, "confidence": ${quoted(DIAGNOSIS_CONFIDENCES)}, "check": ${quoted(VERIFICATION_CHECKS)}, "location": string|null}.`,
  'cause: the most likely cause; "browser-compatibility" needs the browser runtime.',
  'check: the manual check that best confirms or refutes it; "inspect-location" needs a location.',
  'location: one "location" value from evidence.candidates when it supports the cause, otherwise null.',
].join('\n')

export function diagnosisPrompt(evidence: DiagnosisEvidence): string {
  return `${INSTRUCTIONS}\nevidence: ${JSON.stringify(evidence)}`
}

const answer = z.strictObject({
  cause: z.enum(DIAGNOSIS_CAUSES),
  confidence: z.enum(DIAGNOSIS_CONFIDENCES),
  check: z.enum(VERIFICATION_CHECKS),
  location: z.string().nullable(),
})

/** The validated diagnosis, or `undefined` when the answer breaks any rule. */
export function parseDiagnosis(raw: string, evidence: DiagnosisEvidence): Diagnosis | undefined {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return undefined
  }
  const parsed = answer.safeParse(value)
  if (!parsed.success) return undefined
  const { cause, confidence, check, location } = parsed.data
  let supported: SourceCandidate | null = null
  if (location !== null) {
    // The fingerprint covers the runtime, so at most one candidate carries a location.
    const match = evidence.candidates.find((candidate) => candidate.location === location)
    if (!match) return undefined
    supported = { ...match }
  }
  if (check === 'inspect-location' && !supported) return undefined
  if (cause === 'browser-compatibility' && !evidence.runtimes.includes('browser')) return undefined
  return {
    hypothesis: { cause, statement: statement(cause, evidence, supported) },
    confidence,
    verification: { check, step: verificationStep(check, evidence, supported) },
    location: supported,
  }
}

function statement(
  cause: DiagnosisCause,
  evidence: DiagnosisEvidence,
  location: SourceCandidate | null,
): string {
  const types = evidence.errorTypes.join(' or ')
  const where = location ? ` at ${location.location}` : ''
  const release = `${evidence.service} ${evidence.release}`
  switch (cause) {
    case 'browser-compatibility':
      return `A browser feature that ${release} relies on${where} is missing for some clients, raising ${types}.`
    case 'configuration':
      return `The configuration of ${evidence.service} in ${evidence.environment} differs from what ${evidence.release} expects${where}, raising ${types}.`
    case 'dependency-failure':
      return `A dependency that ${release} calls${where} fails, and the failure surfaces as ${types}.`
    case 'release-change':
      return `A change shipped in ${release} raises ${types}${where}.`
    case 'resource-limit':
      return `A ${evidence.runtimes.join(' or ')} runtime limit is reached in ${release}${where}, surfacing as ${types}.`
    case 'unexpected-input':
      return `Input that ${release} does not expect reaches the failing code${where} and raises ${types}.`
  }
}

function verificationStep(
  check: VerificationCheck,
  evidence: DiagnosisEvidence,
  location: SourceCandidate | null,
): string {
  const types = evidence.errorTypes.join(' or ')
  switch (check) {
    case 'compare-releases':
      return `Compare this incident's ${types} occurrences in ${evidence.service} ${evidence.release} with the release deployed before it.`
    case 'correlate-rollout':
      return `Check whether the first occurrence at ${evidence.releaseFirstObservedAt} follows the rollout of ${evidence.service} ${evidence.release} to ${evidence.environment}.`
    case 'inspect-location':
      return `Review the code identified by ${location?.location} (${location?.runtime}) in ${evidence.release} for a path that can raise ${types}.`
    case 'reproduce-error-type':
      return `Reproduce a ${types} on the ${evidence.runtimes.join(' or ')} runtime of ${evidence.service} ${evidence.release} outside ${evidence.environment}.`
  }
}
