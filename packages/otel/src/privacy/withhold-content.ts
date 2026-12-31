import { REDACTED, sanitizeAttributes, unwrapOtlpAnyValue } from '../sanitize'

const CONTENT_KEYS = new Set([
  'body',
  'content',
  'new_context',
  'system_reminders',
  'system_prompt_preview',
  'response.model_output',
  'gen_ai.input.messages',
  'gen_ai.output.messages',
  'gen_ai.system_instructions',
  'gen_ai.tool.call.arguments',
  'gen_ai.tool.call.result',
])

/** Raw bodies and shell command lines, qualified or not; `command_name` and sizes do not match. */
const CONTENT_KEY_RE = /\.body$|(?:^|\.|(?:^|[._])(?:shell|bash|full)_)command(?:_line|_args)?$/i

/**
 * Free error text, which can quote prompts or tool data. Types, codes, classes and counters do not
 * match, nor do `*_error` flags.
 */
const ERROR_TEXT_KEY_RE =
  /(?:^|\.)(?:error|exception)$|^stack$|(?:^|[._])(?:(?:error|exception)[._]?(?:message|stack)|stack[._]?trace)$/i

/** Members that identify an error inside a structured `error` or `exception` value. */
const ERROR_ID_KEY_RE = /^(?:(?:error|exception)[._]?)?(?:type|code|name|class|category|status)$/i

/** Text that starts as JSON and holds a member, although it does not parse, as when it was cut. */
const BROKEN_JSON_RE = /^\s*(?:\{\s*"|\[\s*(?:["{[\d-]|true|false|null)).*"\s*:/s

/** JSON text is stored only when the decoder and every key rule leave it exactly as it was sent. */
function withholdJsonText(text: string, maxStringChars: number): string {
  if (!/^\s*[[{]/.test(text)) return text
  const value = unwrapOtlpAnyValue({ stringValue: text }, maxStringChars)
  if (typeof value === 'string') return BROKEN_JSON_RE.test(text) ? '' : text
  const known = sanitizeAttributes({ value }, { captureContent: false, maxStringChars })
  return JSON.stringify(withholdValue(known.value, false, maxStringChars)) === text ? text : ''
}

function withholdValue(value: unknown, isErrorText: boolean, maxStringChars: number): unknown {
  if (typeof value === 'string') {
    if (!isErrorText) return withholdJsonText(value, maxStringChars)
    // Never longer than the text, so the row stays within its byte cap.
    return value.trim() === '' ? value : REDACTED.slice(0, value.length)
  }
  if (typeof value !== 'object' || value === null) return value
  if (Array.isArray(value)) {
    return value.map((item) => withholdValue(item, isErrorText, maxStringChars))
  }
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (CONTENT_KEYS.has(key.toLowerCase()) || CONTENT_KEY_RE.test(key)) continue
    const isErrorId = typeof entry === 'string' && ERROR_ID_KEY_RE.test(key)
    const isText = ERROR_TEXT_KEY_RE.test(key) || (isErrorText && !isErrorId)
    out[key] = withholdValue(entry, isText, maxStringChars)
  }
  return out
}

/**
 * With content capture off, the stored form of the attributes a row keeps: error text is masked and
 * content that the key rules of `sanitize.ts` let through is removed. It runs after the byte caps
 * chose the attributes and only makes values smaller, so it never changes which others are kept.
 */
export function withholdContent(attributesJson: string, maxStringChars: number): string {
  return JSON.stringify(withholdValue(JSON.parse(attributesJson), false, maxStringChars))
}
