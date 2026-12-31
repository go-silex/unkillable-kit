import { REDACTED } from '../sanitize'
import { isContentKey, isErrorTextKey, isFailureKey } from './content-keys'
import { isPlainScalar, type TextMetadata, textRule } from './text-metadata'

/** Never longer than what it replaces, so the row stays within its byte cap. */
const marker = (length: number) => REDACTED.slice(0, Math.max(0, length))

/**
 * Whether a refused value stays visible, as a marker or an empty container, so that readers and
 * `select` rules can tell it from an absent one.
 */
const leavesTrace = (key: string, declared?: TextMetadata) =>
  textRule(key, declared) !== undefined || isFailureKey(key)

function withholdText(text: string, key: string, inError: boolean, declared?: TextMetadata) {
  const masked = text.trim() === '' ? text : marker(text.length)
  if (isErrorTextKey(key)) return masked
  if (textRule(key, declared)?.(text)) return text
  if (inError) return masked
  if (isPlainScalar(text)) return text
  return leavesTrace(key, declared) ? masked : undefined
}

/** The stored form of one value, or undefined when nothing of it may be stored. */
function withholdValue(
  value: unknown,
  key: string,
  inError: boolean,
  declared?: TextMetadata,
): unknown {
  if (typeof value === 'string') return withholdText(value, key, inError, declared)
  if (typeof value !== 'object' || value === null) return value
  // Without the two quotes a string adds.
  if (declared?.has(key)) return marker(JSON.stringify(value).length - 2)
  const isErrorValue = inError || isErrorTextKey(key)
  if (Array.isArray(value)) {
    // Items have no name of their own: only error markers, numbers, flags and members remain.
    const items = value
      .map((item) => withholdValue(item, '', isErrorValue, declared))
      .filter((item) => item !== undefined)
    const isKept = items.length > 0 || value.length === 0 || leavesTrace(key, declared)
    return isKept ? items : undefined
  }
  const entries = Object.entries(value)
  const kept = withholdMembers(entries, isErrorValue, declared)
  const isKept = entries.length === 0 || Object.keys(kept).length > 0 || leavesTrace(key, declared)
  return isKept ? kept : undefined
}

function withholdMembers(
  entries: [string, unknown][],
  inError: boolean,
  declared?: TextMetadata,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, entry] of entries) {
    if (isContentKey(key)) continue
    const stored = withholdValue(entry, key, inError, declared)
    if (stored !== undefined) out[key] = stored
  }
  return out
}

/**
 * With content capture off, the stored form of the attributes a row keeps: text stays only under a
 * recognized or declared metadata name that accepts it, and error text becomes a marker. It runs after the byte
 * caps chose the attributes and only makes them smaller, so it never changes which others are kept.
 */
export function withholdContent(attributesJson: string, declared?: TextMetadata): string {
  const attributes = JSON.parse(attributesJson) as Record<string, unknown>
  return JSON.stringify(withholdMembers(Object.entries(attributes), false, declared))
}
