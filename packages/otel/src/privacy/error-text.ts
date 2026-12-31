import { REDACTED } from './stored-text'

/**
 * Free error text, which can quote prompts or tool data. Types, codes, classes and counters do not
 * match, nor do `*_error` flags.
 */
const ERROR_TEXT_KEY_RE =
  /(?:^|\.)(?:error|exception)$|^stack$|(?:^|[._])(?:(?:error|exception)[._]?(?:message|stack)|stack[._]?trace)$/i

/** Members that identify an error inside a structured `error` or `exception` value. */
const ERROR_ID_KEY_RE = /^(?:(?:error|exception)[._]?)?(?:type|code|name|class|category|status)$/i

/** Whether the text under `key` is error text, given that its parent may be an error value. */
export function isErrorTextKey(key: string, value: unknown, inError: boolean): boolean {
  if (ERROR_TEXT_KEY_RE.test(key)) return true
  return inError && !(typeof value === 'string' && ERROR_ID_KEY_RE.test(key))
}

/**
 * The marker for error text, so readers still see that there was an error. It is cut to the length
 * of shorter text: masking then never pushes other attributes out of a row's byte cap.
 */
export function maskErrorText(text: string): string {
  return text.trim() === '' ? text : REDACTED.slice(0, text.length)
}
