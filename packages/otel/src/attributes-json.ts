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

/** Removes the members named in `keys` from `members` and returns them in `keys` order. */
function takeKeys(members: Map<string, AttributeFragment>, keys: readonly string[]) {
  const taken: AttributeFragment[] = []
  for (const key of keys) {
    const fragment = members.get(key)
    if (!fragment) continue
    taken.push(fragment)
    members.delete(key)
  }
  return taken
}

/**
 * Serialize each attribute once. With a budget, keep the `keepFirst` members that fit, in order,
 * then the smallest others that fit, so a shared group (resource attributes) costs at most
 * `budgetBytes` in every row that repeats it.
 */
export function toAttributeFragments(
  attrs: Record<string, unknown>,
  budgetBytes = Number.POSITIVE_INFINITY,
  keepFirst: readonly string[] = [],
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
  const others = new Map(fragments.map((fragment) => [fragment.key, fragment]))
  const kept: AttributeFragment[] = []
  let size = 0
  for (const fragment of takeKeys(others, keepFirst)) {
    if (size + fragment.bytes + 1 > budgetBytes) continue
    kept.push(fragment)
    size += fragment.bytes + 1
  }
  for (const fragment of [...others.values()].sort((a, b) => a.bytes - b.bytes)) {
    if (size + fragment.bytes + 1 > budgetBytes) break
    kept.push(fragment)
    size += fragment.bytes + 1
  }
  return kept
}

/**
 * Join fragment groups into one JSON object of at most `maxBytes` UTF-8 bytes. Later groups
 * override earlier keys, and `reserved` members override them all. When the members do not
 * fit, the members named in `keepFirst` are kept first, in order, then the `reserved` members,
 * each one only if it fits with those already kept; then `"_truncated":true` and the smallest
 * others that still fit. A cap too small for the marker keeps only those first members. A
 * `reserved` member therefore never displaces a `keepFirst` one.
 */
export function composeAttributesJson(
  groups: readonly (readonly AttributeFragment[])[],
  maxBytes = DEFAULT_MAX_ATTRIBUTES_BYTES,
  reserved: readonly AttributeFragment[] = [],
  keepFirst: readonly string[] = [],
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
  for (const fragment of reserved) merged.delete(fragment.key)
  const fitting = fittingInOrder([...takeKeys(merged, keepFirst), ...reserved], maxBytes)
  const kept = fitting.map((fragment) => fragment.json)
  // Sizes are exact: braces, members and one comma between consecutive members. First members
  // outrank the marker; with the marker last, every other member is followed by a comma.
  let size = fitting.reduce((sum, fragment) => sum + fragment.bytes + 1, 2)
  size += TRUNCATED_MEMBER.length
  if (size > maxBytes) return `{${kept.join(',')}}`
  for (const fragment of [...merged.values()].sort((a, b) => a.bytes - b.bytes)) {
    if (size + fragment.bytes + 1 > maxBytes) break
    kept.push(fragment.json)
    size += fragment.bytes + 1
  }
  kept.push(TRUNCATED_MEMBER)
  return `{${kept.join(',')}}`
}

/** The `first` members, in order, that fit together in an object of `maxBytes`. */
function fittingInOrder(
  first: readonly AttributeFragment[],
  maxBytes: number,
): AttributeFragment[] {
  const kept: AttributeFragment[] = []
  let size = 2
  for (const fragment of first) {
    const cost = fragment.bytes + (kept.length > 0 ? 1 : 0)
    if (fragment.key === TRUNCATED_KEY || size + cost > maxBytes) continue
    kept.push(fragment)
    size += cost
  }
  return kept
}

/** Serialize attributes to a valid JSON object guaranteed to stay within `maxBytes`. */
export function serializeBoundedAttributes(
  attrs: Record<string, unknown>,
  maxBytes = DEFAULT_MAX_ATTRIBUTES_BYTES,
): string {
  return composeAttributesJson([toAttributeFragments(attrs)], maxBytes)
}
