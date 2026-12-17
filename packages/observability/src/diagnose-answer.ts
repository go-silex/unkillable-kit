/**
 * The fixed diagnosis prompt and the strict validation of the model's answer. The prompt holds
 * only server text and validated evidence tokens; the answer must be one JSON object of plain
 * advisory text, and may name only a location the evidence supplied.
 */
import * as z from 'zod'
import type { DiagnosisEvidence, SourceCandidate } from './diagnose-evidence'

export const DIAGNOSIS_CONFIDENCES = ['low', 'medium', 'high'] as const

export type DiagnosisConfidence = (typeof DIAGNOSIS_CONFIDENCES)[number]

/** Longest accepted hypothesis or verification step, in characters. */
export const MAX_DIAGNOSIS_TEXT_CHARS = 280

/** Advisory only: nothing in it is executed, fetched or applied. */
export interface Diagnosis {
  hypothesis: string
  confidence: DiagnosisConfidence
  verification: string
  /** A supplied candidate whose fingerprint matches the group, or `null`. */
  location: SourceCandidate | null
}

const INSTRUCTIONS = [
  'You assist an operator investigating a grouped application exception.',
  'The evidence below is technical metadata only. It holds no message, stack, source or user data.',
  'Reply with exactly one JSON object and nothing else:',
  '{"hypothesis": string, "confidence": "low"|"medium"|"high", "verification": string, "location": string|null}.',
  `hypothesis: one likely cause, plain text, at most ${MAX_DIAGNOSIS_TEXT_CHARS} characters.`,
  `verification: one manual check that confirms or refutes it, plain text, at most ${MAX_DIAGNOSIS_TEXT_CHARS} characters.`,
  'location: one "location" value from evidence.candidates when it supports the hypothesis, otherwise null.',
  'Do not write paths, URLs, commands, code or remediation steps.',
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

const text = z
  .string()
  .trim()
  .min(1)
  .max(MAX_DIAGNOSIS_TEXT_CHARS)
  .regex(PLAIN_TEXT)
  .refine((value) => !/\bwww\./i.test(value))

const answer = z.strictObject({
  hypothesis: text,
  confidence: z.enum(DIAGNOSIS_CONFIDENCES),
  verification: text,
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
  const { hypothesis, confidence, verification, location } = parsed.data
  let supported: SourceCandidate | null = null
  if (location !== null) {
    // The fingerprint covers the runtime, so at most one candidate carries a location.
    const match = evidence.candidates.find((candidate) => candidate.location === location)
    if (!match) return undefined
    supported = { ...match }
  }
  return { hypothesis, confidence, verification, location: supported }
}
