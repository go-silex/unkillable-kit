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

/** Content names beyond those `sanitize.ts` drops: no value under them is stored. */
export function isContentKey(key: string): boolean {
  return CONTENT_KEYS.has(key.toLowerCase()) || CONTENT_KEY_RE.test(key)
}

export function isErrorTextKey(key: string): boolean {
  return ERROR_TEXT_KEY_RE.test(key)
}
