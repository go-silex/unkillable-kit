/**
 * The fixed diagnosis prompt and the strict validation of the model's answer. The prompt holds
 * only server text and validated evidence tokens. The answer must be one JSON object: a plain
 * hypothesis, a confidence, one check from a closed list that the server words itself, and a
 * location only from the evidence.
 */
import * as z from 'zod'
import type { DiagnosisEvidence, SourceCandidate } from './diagnose-evidence'

export const DIAGNOSIS_CONFIDENCES = ['low', 'medium', 'high'] as const

export type DiagnosisConfidence = (typeof DIAGNOSIS_CONFIDENCES)[number]

/** Manual checks the model may choose; the server writes each step from evidence tokens. */
export const VERIFICATION_CHECKS = [
  'compare-releases',
  'correlate-rollout',
  'inspect-location',
  'reproduce-error-type',
] as const

export type VerificationCheck = (typeof VERIFICATION_CHECKS)[number]

/** Longest accepted hypothesis, in characters. */
export const MAX_DIAGNOSIS_TEXT_CHARS = 280

/** Advisory only: nothing in it is executed, fetched or applied. */
export interface Diagnosis {
  hypothesis: string
  confidence: DiagnosisConfidence
  /** `step` is server text built only from validated evidence tokens. */
  verification: { check: VerificationCheck; step: string }
  /** A supplied candidate whose fingerprint matches the group, or `null`. */
  location: SourceCandidate | null
}

const INSTRUCTIONS = [
  'You assist an operator investigating a grouped application exception.',
  'The evidence below is technical metadata only. It holds no message, stack, source or user data.',
  'Reply with exactly one JSON object and nothing else:',
  `{"hypothesis": string, "confidence": ${DIAGNOSIS_CONFIDENCES.map((c) => `"${c}"`).join('|')}, "check": ${VERIFICATION_CHECKS.map((c) => `"${c}"`).join('|')}, "location": string|null}.`,
  `hypothesis: one likely cause, one plain sentence of at most ${MAX_DIAGNOSIS_TEXT_CHARS} characters.`,
  'check: the manual check that best confirms or refutes it; "inspect-location" needs a location.',
  'location: one "location" value from evidence.candidates when it supports the hypothesis, otherwise null.',
  'Do not write paths, URLs, host names, commands, code or remediation steps.',
].join('\n')

export function diagnosisPrompt(evidence: DiagnosisEvidence): string {
  return `${INSTRUCTIONS}\nevidence: ${JSON.stringify(evidence)}`
}

/**
 * Letters, digits, spaces and sentence punctuation. Slashes, backslashes, backticks, angle
 * brackets, braces, brackets, pipes, `$`, `&`, `@` and control characters are refused, so no
 * path, URL, markup, template or shell command can pass.
 */
const PLAIN_TEXT = /^[\p{L}\p{N} .,:;'"()?!%+=_#-]+$/u
/** A scheme followed by anything but a space, such as `https:host` or `mailto:x`. */
const SCHEME = /[A-Za-z][A-Za-z0-9+.-]*:[^\s]/
/** A dotted token: a host, a file name or an identifier. */
const DOTTED = /[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)+/gu
const NUMBER = /^\d+(?:\.\d+)+$/

const answer = z.strictObject({
  hypothesis: z.string().trim().min(1).max(MAX_DIAGNOSIS_TEXT_CHARS).regex(PLAIN_TEXT),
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
  const { hypothesis, confidence, check, location } = parsed.data
  if (SCHEME.test(hypothesis) || !dottedTokensKnown(hypothesis, evidence)) return undefined
  let supported: SourceCandidate | null = null
  if (location !== null) {
    // The fingerprint covers the runtime, so at most one candidate carries a location.
    const match = evidence.candidates.find((candidate) => candidate.location === location)
    if (!match) return undefined
    supported = { ...match }
  }
  if (check === 'inspect-location' && !supported) return undefined
  return {
    hypothesis,
    confidence,
    verification: { check, step: verificationStep(check, evidence, supported) },
    location: supported,
  }
}

/** Every dotted token names an evidence value or is a number: no invented host, file or id. */
function dottedTokensKnown(text: string, evidence: DiagnosisEvidence): boolean {
  const known = new Set<string>([
    evidence.service,
    evidence.environment,
    evidence.release,
    ...evidence.errorTypes,
    ...evidence.candidates.map((candidate) => candidate.location),
  ])
  for (const [token] of text.matchAll(DOTTED)) {
    if (!(known.has(token) || NUMBER.test(token))) return false
  }
  return true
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
