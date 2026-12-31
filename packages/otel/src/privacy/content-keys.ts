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

const FAILURE_KEY_RE = /error|status_code$/i

/** Content names beyond those `sanitize.ts` drops: no value under them is stored. */
export function isContentKey(key: string): boolean {
  return CONTENT_KEYS.has(key.toLowerCase()) || CONTENT_KEY_RE.test(key)
}

export function isErrorTextKey(key: string): boolean {
  return ERROR_TEXT_KEY_RE.test(key)
}

/**
 * Names read as a sign of failure: any that contain `error`, any status code and the error text
 * names. A name with spaces may be a sentence, so it is not one.
 */
export function isFailureKey(key: string): boolean {
  return !/\s/.test(key) && (FAILURE_KEY_RE.test(key) || isErrorTextKey(key))
}
