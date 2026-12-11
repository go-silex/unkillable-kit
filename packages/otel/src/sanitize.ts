import { DEFAULT_MAX_ATTRIBUTES_BYTES, DEFAULT_MAX_STRING_CHARS } from './types'

const MAX_VALUE_DEPTH = 6
const MAX_ARRAY_ITEMS = 64

/** Identifier and token-counter attributes preserved even when content capture is off. */
const ALWAYS_ALLOWED_KEYS: Record<string, true> = {
  'prompt.id': true,
  prompt_id: true,
  input_tokens: true,
  output_tokens: true,
  cache_read_tokens: true,
  cache_creation_tokens: true,
  token_type: true,
  tokens: true,
}

const CREDENTIAL_KEY_RE =
  /(?:^|[._-])(authorization|cookie|set-cookie|password|passwd|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|private[_-]?key|bearer|credential)(?:$|[._-])/i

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
  tool_output: true,
  tool_content: true,
  tool_result_content: true,
  body_content: true,
  message_content: true,
  completion: true,
}

const CONTENT_SUFFIX_RE = /(?:[._])(prompt|prompt_text|response|response_text|raw_body|api_body)$/i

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
  maxAttributesBytes?: number
}

/** Remove NUL bytes (rejected by SQLite CHECKs) and bound length cleanly. */
export function cleanBoundedString(value: string, maxChars: number): string {
  const withoutNul = value.includes('\0') ? value.replaceAll('\0', '') : value
  if (withoutNul.length <= maxChars) return withoutNul
  return withoutNul.slice(0, maxChars)
}

export function isSensitiveAttributeKey(key: string, captureContent: boolean): boolean {
  const lower = key.trim().toLowerCase()
  if (!lower) return true
  if (Object.hasOwn(ALWAYS_ALLOWED_KEYS, lower)) return false
  if (CREDENTIAL_KEY_RE.test(lower)) return true
  if (captureContent) return false
  return Object.hasOwn(CONTENT_EXACT_KEYS, lower) || CONTENT_SUFFIX_RE.test(lower)
}

/** Decode an OTLP JSON AnyValue into a plain JSON-safe value with bounded depth and size. */
export function unwrapOtlpAnyValue(
  input: OtlpAnyValueInput | null | undefined,
  maxStringChars = DEFAULT_MAX_STRING_CHARS,
  depth = 0,
): unknown {
  if (!input || depth > MAX_VALUE_DEPTH) return null
  if (typeof input.stringValue === 'string') {
    return cleanBoundedString(input.stringValue, maxStringChars)
  }
  if (typeof input.boolValue === 'boolean') return input.boolValue
  if (typeof input.doubleValue === 'number' && Number.isFinite(input.doubleValue)) {
    return input.doubleValue
  }
  if (input.intValue !== undefined && input.intValue !== null) {
    const parsed = Number(input.intValue)
    return Number.isFinite(parsed) ? parsed : cleanBoundedString(String(input.intValue), 64)
  }
  if (typeof input.bytesValue === 'string') {
    return cleanBoundedString(input.bytesValue, maxStringChars)
  }
  const items = input.arrayValue?.values
  if (Array.isArray(items)) {
    return items
      .slice(0, MAX_ARRAY_ITEMS)
      .map((item) => unwrapOtlpAnyValue(item, maxStringChars, depth + 1))
  }
  const entries = input.kvlistValue?.values
  if (Array.isArray(entries)) return unwrapKvlist(entries, maxStringChars, depth + 1)
  return null
}

function unwrapKvlist(
  entries: readonly OtlpKeyValueInput[],
  maxStringChars: number,
  depth: number,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const entry of entries) {
    if (typeof entry.key === 'string' && entry.key.length > 0) {
      out[entry.key] = unwrapOtlpAnyValue(entry.value, maxStringChars, depth)
    }
  }
  return out
}

/** Convert an OTLP KeyValue array into a flat record without mutating nested entries yet. */
export function decodeOtlpAttributes(
  items: readonly OtlpKeyValueInput[] | null | undefined,
  maxStringChars = DEFAULT_MAX_STRING_CHARS,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (!items) return out
  for (const item of items) {
    if (typeof item.key === 'string' && item.key.length > 0) {
      out[item.key] = unwrapOtlpAnyValue(item.value, maxStringChars, 0)
    }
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
  if (typeof value === 'string') return cleanBoundedString(value, maxStringChars)
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'boolean') return value
  if (depth >= MAX_VALUE_DEPTH) return null
  if (Array.isArray(value)) {
    return value
      .slice(0, MAX_ARRAY_ITEMS)
      .map((v) => sanitizeValue(v, captureContent, maxStringChars, depth + 1))
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (isSensitiveAttributeKey(k, captureContent)) continue
      out[cleanBoundedString(k, 256)] = sanitizeValue(v, captureContent, maxStringChars, depth + 1)
    }
    return out
  }
  return null
}

/** Strip sensitive keys according to org privacy posture and cap string values. */
export function sanitizeAttributes(
  raw: Record<string, unknown>,
  options: SanitizeOptions,
): Record<string, unknown> {
  const maxChars = options.maxStringChars ?? DEFAULT_MAX_STRING_CHARS
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (isSensitiveAttributeKey(key, options.captureContent)) continue
    out[cleanBoundedString(key, 256)] = sanitizeValue(value, options.captureContent, maxChars, 0)
  }
  return out
}

const UTF8_ENCODER = new TextEncoder()

/** Serialize attributes to a valid JSON object guaranteed to stay within byte & char caps. */
export function serializeBoundedAttributes(
  attrs: Record<string, unknown>,
  maxBytes = DEFAULT_MAX_ATTRIBUTES_BYTES,
): string {
  const initial = JSON.stringify(attrs)
  if (initial.length <= maxBytes && UTF8_ENCODER.encode(initial).byteLength <= maxBytes) {
    return initial
  }

  // Drop largest entries first until valid JSON fits within the cap.
  const entries = Object.entries(attrs).map(([k, v]) => ({
    key: k,
    value: v,
    size: UTF8_ENCODER.encode(JSON.stringify(v)).byteLength,
  }))
  entries.sort((a, b) => a.size - b.size)

  const kept: Record<string, unknown> = {}
  let truncated = false
  for (const entry of entries) {
    const candidate = { ...kept, [entry.key]: entry.value, _truncated: true }
    const serialized = JSON.stringify(candidate)
    if (serialized.length <= maxBytes && UTF8_ENCODER.encode(serialized).byteLength <= maxBytes) {
      kept[entry.key] = entry.value
    } else {
      truncated = true
    }
  }
  if (truncated) {
    const withMarker = JSON.stringify({ ...kept, _truncated: true })
    if (withMarker.length <= maxBytes && UTF8_ENCODER.encode(withMarker).byteLength <= maxBytes) {
      return withMarker
    }
  }
  const fallback = JSON.stringify(kept)
  return fallback.length <= maxBytes && UTF8_ENCODER.encode(fallback).byteLength <= maxBytes
    ? fallback
    : '{}'
}
