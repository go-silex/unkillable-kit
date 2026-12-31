import { DEFAULT_MAX_STRING_CHARS } from './types'

const MAX_VALUE_DEPTH = 6
const MAX_ARRAY_ITEMS = 64
const MAX_OBJECT_KEYS = 128
const MAX_KEY_CHARS = 256
/** JSON-encoded attribute strings up to this size are decoded so nested keys get filtered. */
const MAX_JSON_STRING_CHARS = 65_536
export const REDACTED = '[redacted]'

/** Identifier and token-counter attributes preserved even when content capture is off. */
const ALWAYS_ALLOWED_KEYS: Record<string, true> = {
  'prompt.id': true,
  prompt_id: true,
  input_tokens: true,
  output_tokens: true,
  cache_read_tokens: true,
  cache_creation_tokens: true,
  token_type: true,
  token_count: true,
  tokens: true,
}

const CREDENTIAL_KEY_RE =
  /(?:^|[._-])(authorization|cookie|set-cookie|password|passwd|secret|api[_-]?key|(?:access|refresh|auth|id|session)?[_-]?token|private[_-]?key|bearer|credentials?)(?:$|[._-])/i

const CONTENT_EXACT_KEYS: Record<string, true> = {
  prompt: true,
  prompt_text: true,
  user_prompt: true,
  assistant_response: true,
  response: true,
  response_text: true,
  raw_api_body: true,
  api_request_body: true,
  api_response_body: true,
  tool_input: true,
  tool_parameters: true,
  arguments: true,
  output: true,
  'workspace.host_paths': true,
  'process.owner': true,
  tool_output: true,
  tool_result: true,
  tool_content: true,
  tool_result_content: true,
  bash_command: true,
  full_command: true,
  body_content: true,
  message_content: true,
  completion: true,
}

const CONTENT_SUFFIX_RE = /(?:[._])(prompt|prompt_text|response|response_text|raw_body|api_body)$/i

/** A credential assignment inside free text or a JSON fragment (`"api_key": …`, `x-auth-token=…`). */
const EMBEDDED_CREDENTIAL_RE =
  /["']?(?:authorization|password|passwd|secret|api[_-]?key|token|private[_-]?key|cookie|credentials?)["']?\s*[:=]/i

/**
 * Known credential shapes. Generic prefixes (`Bearer`, `sk-`, `sk_`) need a word boundary so
 * identifiers such as `risk-assessment-checklist` survive; distinctive formats match anywhere,
 * even glued to a preceding word.
 */
const SECRET_TOKEN_RE =
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}|\b(?:sk-[A-Za-z0-9_-]{16,}|sk_[A-Za-z0-9_]{16,})|otlp_[0-9a-f]{48}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}/g

export interface OtlpKeyValueInput {
  key: string
  value?: OtlpAnyValueInput | null
}

export interface OtlpAnyValueInput {
  stringValue?: string | null
  boolValue?: boolean | null
  intValue?: string | number | null
  doubleValue?: number | null
  bytesValue?: string | null
  arrayValue?: { values?: OtlpAnyValueInput[] | null } | null
  kvlistValue?: { values?: OtlpKeyValueInput[] | null } | null
}

export interface SanitizeOptions {
  captureContent: boolean
  maxStringChars?: number
}

/** Remove NUL bytes (rejected by SQLite CHECKs) and bound length cleanly. */
export function cleanBoundedString(value: string, maxChars: number): string {
  const withoutNul = value.includes('\0') ? value.replaceAll('\0', '') : value
  return withoutNul.slice(0, maxChars)
}

/** Replace a whole string carrying a credential assignment, and known token shapes inside it. */
export function redactSensitiveText(value: string): string {
  if (EMBEDDED_CREDENTIAL_RE.test(value)) return REDACTED
  return value.replace(SECRET_TOKEN_RE, REDACTED)
}

/**
 * The stored form of a telemetry string: NULs removed, then credentials redacted, then bounded.
 * Matching the NUL-free text keeps a NUL from splitting a credential past the matcher, and
 * redacting before the cap keeps a cut from shortening a credential below its matcher's length.
 */
export function boundStoredText(value: string, maxChars: number): string {
  const withoutNul = value.includes('\0') ? value.replaceAll('\0', '') : value
  const redacted = redactSensitiveText(withoutNul)
  return redacted.length <= maxChars ? redacted : redacted.slice(0, maxChars)
}

/** The stored form of an attribute key, or null when it is empty, too long or has control chars. */
function canonicalKey(key: string): string | null {
  for (let i = 0; i < key.length; i += 1) {
    const code = key.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return null
  }
  const trimmed = key.trim()
  return trimmed.length > 0 && trimmed.length <= MAX_KEY_CHARS ? trimmed : null
}

/** True when the attribute must not be persisted: ambiguous keys, credentials, or content when capture is off. */
export function isSensitiveAttributeKey(key: string, captureContent: boolean): boolean {
  const canonical = canonicalKey(key)
  if (canonical === null) return true
  const lower = canonical.toLowerCase()
  if (Object.hasOwn(ALWAYS_ALLOWED_KEYS, lower)) return false
  if (CREDENTIAL_KEY_RE.test(lower)) return true
  if (captureContent) return false
  return Object.hasOwn(CONTENT_EXACT_KEYS, lower) || CONTENT_SUFFIX_RE.test(lower)
}

function boundJsonValue(value: unknown, maxStringChars: number, depth: number): unknown {
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string') return boundStoredText(value, maxStringChars)
  if (depth >= MAX_VALUE_DEPTH || typeof value !== 'object') return null
  if (Array.isArray(value)) {
    return value.slice(0, MAX_ARRAY_ITEMS).map((v) => boundJsonValue(v, maxStringChars, depth + 1))
  }
  const out: Record<string, unknown> = {}
  let count = 0
  for (const [k, v] of Object.entries(value)) {
    if (count >= MAX_OBJECT_KEYS) break
    out[k] = boundJsonValue(v, maxStringChars, depth + 1)
    count += 1
  }
  return out
}

/**
 * Decode JSON-encoded objects and arrays (e.g. `tool_parameters`) so privacy rules reach nested
 * keys. JSON too large to decode is dropped: its nested keys could not be filtered.
 */
function decodeStringValue(raw: string, maxStringChars: number, depth: number): unknown {
  if (!/^\s*[[{]/.test(raw)) return boundStoredText(raw, maxStringChars)
  if (raw.length > MAX_JSON_STRING_CHARS) return null
  try {
    return boundJsonValue(JSON.parse(raw) as unknown, maxStringChars, depth)
  } catch {
    // Not JSON: store it as redacted, bounded text.
    return boundStoredText(raw, maxStringChars)
  }
}

function decodeIntValue(raw: string | number): number | string | null {
  // A JSON number past 2^53 was already rounded by JSON.parse: its exact value is lost.
  if (typeof raw === 'number') return Number.isSafeInteger(raw) ? raw : null
  const trimmed = raw.trim()
  if (/^-?\d+$/.test(trimmed)) {
    const parsed = Number(trimmed)
    // Unsafe int64 values stay exact as strings instead of being rounded.
    return Number.isSafeInteger(parsed) ? parsed : trimmed
  }
  return boundStoredText(trimmed, 64) || null
}

/** Decode an OTLP JSON AnyValue into a plain JSON-safe value with bounded depth and size. */
export function unwrapOtlpAnyValue(
  input: OtlpAnyValueInput | null | undefined,
  maxStringChars = DEFAULT_MAX_STRING_CHARS,
  depth = 0,
): unknown {
  if (!input || depth > MAX_VALUE_DEPTH) return null
  if (typeof input.stringValue === 'string') {
    return decodeStringValue(input.stringValue, maxStringChars, depth)
  }
  if (typeof input.boolValue === 'boolean') return input.boolValue
  if (typeof input.doubleValue === 'number' && Number.isFinite(input.doubleValue)) {
    return input.doubleValue
  }
  if (input.intValue !== undefined && input.intValue !== null) {
    return decodeIntValue(input.intValue)
  }
  if (typeof input.bytesValue === 'string') {
    return boundStoredText(input.bytesValue, maxStringChars)
  }
  const items = input.arrayValue?.values
  if (Array.isArray(items)) {
    return items
      .slice(0, MAX_ARRAY_ITEMS)
      .map((item) => unwrapOtlpAnyValue(item, maxStringChars, depth + 1))
  }
  const entries = input.kvlistValue?.values
  if (Array.isArray(entries)) return decodeOtlpAttributes(entries, maxStringChars, depth + 1)
  return null
}

/** Convert an OTLP KeyValue array into a record, keeping at most 128 keys per level. */
export function decodeOtlpAttributes(
  items: readonly OtlpKeyValueInput[] | null | undefined,
  maxStringChars = DEFAULT_MAX_STRING_CHARS,
  depth = 0,
  onAttribute?: (item: OtlpKeyValueInput) => void,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (!items) return out
  let count = 0
  for (const item of items) {
    if (count >= MAX_OBJECT_KEYS) break
    if (typeof item.key === 'string' && item.key.length > 0) {
      onAttribute?.(item)
      out[item.key] = unwrapOtlpAnyValue(item.value, maxStringChars, depth)
      count += 1
    }
  }
  return out
}

function sanitizeRecord(
  value: Record<string, unknown>,
  captureContent: boolean,
  maxStringChars: number,
  depth: number,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (isSensitiveAttributeKey(key, captureContent)) continue
    out[key.trim()] = sanitizeValue(entry, captureContent, maxStringChars, depth)
  }
  return out
}

function sanitizeValue(
  value: unknown,
  captureContent: boolean,
  maxStringChars: number,
  depth: number,
): unknown {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') {
    return boundStoredText(value, maxStringChars)
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'boolean') return value
  if (depth >= MAX_VALUE_DEPTH) return null
  if (Array.isArray(value)) {
    return value
      .slice(0, MAX_ARRAY_ITEMS)
      .map((v) => sanitizeValue(v, captureContent, maxStringChars, depth + 1))
  }
  if (typeof value === 'object') {
    return sanitizeRecord(
      value as Record<string, unknown>,
      captureContent,
      maxStringChars,
      depth + 1,
    )
  }
  return null
}

/** Strip sensitive keys according to org privacy posture, redact secrets and cap string values. */
export function sanitizeAttributes(
  raw: Record<string, unknown>,
  options: SanitizeOptions,
): Record<string, unknown> {
  return sanitizeRecord(
    raw,
    options.captureContent,
    options.maxStringChars ?? DEFAULT_MAX_STRING_CHARS,
    0,
  )
}
