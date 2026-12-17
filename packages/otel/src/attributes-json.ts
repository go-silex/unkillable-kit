import { DEFAULT_MAX_ATTRIBUTES_BYTES } from './types'

/** One serialized `"key":value` member of an attributes object, with its UTF-8 byte length. */
export interface AttributeFragment {
  key: string
  json: string
  bytes: number
}

const TRUNCATED_KEY = '_truncated'
const TRUNCATED_MEMBER = `"${TRUNCATED_KEY}":true`

function utf8ByteLength(text: string): number {
  let bytes = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code < 0x80) {
      bytes += 1
    } else if (code < 0x800) {
      bytes += 2
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      bytes += 4
      i += 1
    } else {
      bytes += 3
    }
  }
  return bytes
}

/**
 * Serialize each attribute once. With a budget, keep the smallest members that fit so a shared
 * group (resource attributes) costs at most `budgetBytes` in every row that repeats it.
 */
export function toAttributeFragments(
  attrs: Record<string, unknown>,
  budgetBytes = Number.POSITIVE_INFINITY,
): AttributeFragment[] {
  const fragments: AttributeFragment[] = []
  let total = 0
  for (const [key, value] of Object.entries(attrs)) {
    const json = `${JSON.stringify(key)}:${JSON.stringify(value ?? null)}`
    const bytes = utf8ByteLength(json)
    fragments.push({ key, json, bytes })
    total += bytes + 1
  }
  if (total <= budgetBytes) return fragments
  fragments.sort((a, b) => a.bytes - b.bytes)
  const kept: AttributeFragment[] = []
  let size = 0
  for (const fragment of fragments) {
    if (size + fragment.bytes + 1 > budgetBytes) break
    kept.push(fragment)
    size += fragment.bytes + 1
  }
  return kept
}

/**
 * Join fragment groups into one JSON object of at most `maxBytes` UTF-8 bytes. Later groups
 * override earlier keys, and `reserved` members override them all. When the members do not
 * fit, `reserved` members are kept first, then `"_truncated":true` and the smallest others
 * that still fit; a cap too small for the marker keeps only the reserved members that fit.
 */
export function composeAttributesJson(
  groups: readonly (readonly AttributeFragment[])[],
  maxBytes = DEFAULT_MAX_ATTRIBUTES_BYTES,
  reserved: readonly AttributeFragment[] = [],
): string {
  const merged = new Map<string, AttributeFragment>()
  for (const group of groups) {
    for (const fragment of group) merged.set(fragment.key, fragment)
  }
  for (const fragment of reserved) merged.set(fragment.key, fragment)
  const members = [...merged.values()]
  const total = members.reduce((sum, fragment) => sum + fragment.bytes + 1, 1)
  if (total <= maxBytes) return `{${members.map((fragment) => fragment.json).join(',')}}`

  merged.delete(TRUNCATED_KEY)
  const kept: string[] = []
  let size = 2
  for (const fragment of reserved) {
    merged.delete(fragment.key)
    if (fragment.key === TRUNCATED_KEY || size + fragment.bytes + 1 > maxBytes) continue
    kept.push(fragment.json)
    size += fragment.bytes + 1
  }
  // Reserved members outrank the marker; other members need room for it too.
  if (size + TRUNCATED_MEMBER.length > maxBytes) return `{${kept.join(',')}}`
  size += TRUNCATED_MEMBER.length
  for (const fragment of [...merged.values()].sort((a, b) => a.bytes - b.bytes)) {
    if (size + fragment.bytes + 1 > maxBytes) break
    kept.push(fragment.json)
    size += fragment.bytes + 1
  }
  kept.push(TRUNCATED_MEMBER)
  return `{${kept.join(',')}}`
}

/** Serialize attributes to a valid JSON object guaranteed to stay within `maxBytes`. */
export function serializeBoundedAttributes(
  attrs: Record<string, unknown>,
  maxBytes = DEFAULT_MAX_ATTRIBUTES_BYTES,
): string {
  return composeAttributesJson([toAttributeFragments(attrs)], maxBytes)
}
