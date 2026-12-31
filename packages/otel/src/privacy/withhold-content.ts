import { REDACTED } from '../sanitize'
import { isContentKey, isErrorTextKey } from './content-keys'
import { type TextMetadata, textRule } from './text-metadata'

/** Numbers and flags that exporters send as text. */
const SCALAR_TEXT_RE = /^(?:true|false|[-+]?\d{1,20}(?:\.\d{1,20})?(?:e[-+]?\d{1,3})?)$/i

function withholdText(text: string, key: string, inError: boolean, declared?: TextMetadata) {
  // Never longer than the text, so the row stays within its byte cap.
  const marker = text.trim() === '' ? text : REDACTED.slice(0, text.length)
  if (isErrorTextKey(key)) return marker
  const rule = textRule(key, declared)
  if (rule?.(text)) return text
  if (inError) return marker
  return SCALAR_TEXT_RE.test(text) ? text : undefined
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
  const isErrorValue = inError || isErrorTextKey(key)
  if (Array.isArray(value)) {
    // Items have no name of their own: only error markers, numbers, flags and members remain.
    const items = value
      .map((item) => withholdValue(item, '', isErrorValue, declared))
      .filter((item) => item !== undefined)
    return items.length > 0 || value.length === 0 ? items : undefined
  }
  const entries = Object.entries(value)
  const kept = withholdMembers(entries, isErrorValue, declared)
  return entries.length === 0 || Object.keys(kept).length > 0 ? kept : undefined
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
 * recognized or declared metadata name, and error text becomes a marker. It runs after the byte
 * caps chose the attributes and only makes them smaller, so it never changes which others are kept.
 */
export function withholdContent(attributesJson: string, declared?: TextMetadata): string {
  const attributes = JSON.parse(attributesJson) as Record<string, unknown>
  return JSON.stringify(withholdMembers(Object.entries(attributes), false, declared))
}
