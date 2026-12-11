import { hashApiKey, parseBearer, timingSafeEqualHex } from '@kit/auth'

/** Dedicated write-only prefix; disjoint from `@kit/auth` `sk_` keys (ADR-0030 D2). */
export const OTEL_INGEST_KEY_PREFIX = 'otlp_'

const INGEST_KEY_BYTES = 24
const INGEST_KEY_PATTERN = /^otlp_[0-9a-f]{48}$/
const LOOKUP_PREFIX_LENGTH = 12

/** Generate a write-only OTLP ingest key (`otlp_` + 48 lowercase hex chars). */
export function generateOtelIngestKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(INGEST_KEY_BYTES))
  const body = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
  return `${OTEL_INGEST_KEY_PREFIX}${body}`
}

/** True only for well-formed write-only `otlp_` keys; rejects `@kit/auth` `sk_` keys. */
export function hasOtelIngestKeyFormat(plaintext: string): boolean {
  return INGEST_KEY_PATTERN.test(plaintext)
}

/** Indexed 12-char lookup prefix (`otlp_` + 7 hex chars); always pair with hash comparison. */
export function otelIngestKeyPrefix(plaintext: string): string {
  if (!hasOtelIngestKeyFormat(plaintext)) {
    throw new Error('Invalid OTLP ingest key format for prefix')
  }
  return plaintext.slice(0, LOOKUP_PREFIX_LENGTH)
}

/** Lowercase SHA-256 hex digest of a plaintext OTLP ingest key. */
export function hashOtelIngestKey(plaintext: string): Promise<string> {
  return hashApiKey(plaintext)
}

/** Constant-time verification of a presented OTLP ingest key against its stored hash. */
export async function verifyOtelIngestKey(
  plaintext: string,
  expectedHash: string,
): Promise<boolean> {
  if (!hasOtelIngestKeyFormat(plaintext)) return false
  const digest = await hashOtelIngestKey(plaintext)
  return timingSafeEqualHex(digest, expectedHash)
}

/** Extract a write-only `otlp_` Bearer token from an Authorization header. */
export function parseOtelBearer(header: string | null | undefined): string | null {
  const token = parseBearer(header)
  if (!(token && hasOtelIngestKeyFormat(token))) return null
  return token
}
