import { asBoolInt, asNumber } from '../otlp-schemas'
import { isSensitiveAttributeKey, redactSensitiveText } from '../sanitize'
import { isContentKey, isErrorTextKey } from './content-keys'

/** One short token, such as an id, a version or a model name: no spaces, quotes or braces. */
const IDENTIFIER = 'identifier'

/** Accepted text: a short identifier, one of fixed values, or a comma-separated list of either. */
export type TextMetadataRule =
  typeof IDENTIFIER | readonly string[] | { list: typeof IDENTIFIER | readonly string[] }

type AcceptText = (text: string) => boolean

declare const defined: unique symbol
/** Declared text attributes, checked by `defineTextMetadata`. */
export type TextMetadata = ReadonlyMap<string, AcceptText> & { readonly [defined]: true }

const MAX_DECLARED = 64
const MAX_VALUES = 64
const MAX_LIST_ITEMS = 64
/** Fixed values, list items and generic names. */
const MAX_VALUE_CHARS = 128
/** A declared `identifier` on its own. */
const MAX_IDENTIFIER_CHARS = 192
/** The longest text column fed by an attribute (`user_email`). */
const MAX_COLUMN_CHARS = 320

const identifierUpTo =
  (maxChars: number): AcceptText =>
  (text) =>
    text.length <= maxChars && /^[A-Za-z0-9][\w.:/@+[\]-]*$/.test(text)
const isShortIdentifier = identifierUpTo(MAX_VALUE_CHARS)
const isDeclaredIdentifier = identifierUpTo(MAX_IDENTIFIER_CHARS)

/** Any spelling of a number or a flag that the column readers accept. */
const isScalar: AcceptText = (text) =>
  asNumber(text, -Number.MAX_VALUE, Number.MAX_VALUE) !== null || asBoolInt(text) !== null

/** A flag or a short decimal number; other bases could carry encoded text. */
export const isPlainScalar: AcceptText = (text) =>
  isScalar(text) && (asBoolInt(text) !== null || /^[\s\d.e+-]{1,40}$/i.test(text))

const names = (accepts: AcceptText, keys: string): [string, AcceptText][] =>
  keys
    .trim()
    .split(/\s+/)
    .map((key) => [key, accepts])

/** Text attributes every Organization keeps with capture off, by lowercase name. */
const STANDARD_RULES: ReadonlyMap<string, AcceptText> = new Map([
  // Readers match the environment and loss markers copy it, so its value is never judged.
  ...names(() => true, 'deployment.environment.name'),
  // Judged by name and length only: several feed columns, which hold these same values.
  ...names(
    (text) => text.length <= MAX_COLUMN_CHARS,
    `
    service.name service.version event.name user.email user_email user.id user_id
    user.account_uuid session.id session_id prompt.id prompt_id tool_name tool.name
    tool_parameters.skill_name skill_name skill.name skill command_name command.name
    mcp_server_name tool_parameters.mcp_server_name mcp.server
    mcp_tool_name tool_parameters.mcp_tool_name mcp.tool
    model gen_ai.request.model decision error_type error.type
    deployment.environment service.namespace service.instance.id
    telemetry.sdk.name telemetry.sdk.language telemetry.sdk.version
    host.name host.id host.arch os.type os.name os.version
    process.runtime.name process.runtime.version cloud.provider cloud.platform cloud.region
    http.request.method http.route db.system.name db.operation.name
    kit.fingerprint kit.runtime kit.location trace_id span_id event.kind event.timestamp
    gen_ai.response.model gen_ai.provider.name gen_ai.operation.name gen_ai.conversation.id
    gen_ai.tool.name gen_ai.token.type token_type
    error_code error.code error_name error.name error_class error.class
    exception.type exception.code
    `,
  ),
  ...names(
    isScalar,
    `
    duration_ms duration.ms cost_usd cost.usd success
    input_tokens output_tokens cache_read_tokens cache_creation_tokens
    input_token_count output_token_count cached_token_count
    status_code http.status_code http.response.status_code
    `,
  ),
  // Too generic to trust with a sentence.
  ...names(
    (text) => isShortIdentifier(text) || isScalar(text),
    'type code name class category status kind',
  ),
])

function compileRule(name: string, rule: TextMetadataRule): AcceptText {
  if (typeof rule === 'object' && 'list' in rule) {
    const accepts = rule.list === IDENTIFIER ? isShortIdentifier : compileRule(name, rule.list)
    return (text) => {
      const items = text.split(',', MAX_LIST_ITEMS + 1)
      return items.length <= MAX_LIST_ITEMS && items.every((item) => accepts(item.trim()))
    }
  }
  if (rule === IDENTIFIER) return isDeclaredIdentifier
  const isValid =
    Array.isArray(rule) &&
    rule.length > 0 &&
    rule.length <= MAX_VALUES &&
    rule.every((v) => typeof v === 'string' && v !== '' && v.length <= MAX_VALUE_CHARS)
  if (!isValid) throw new TypeError(`Invalid text metadata rule for "${name}"`)
  const values = new Set<string>(rule)
  return (text) => values.has(text)
}

/**
 * Declare the text attributes a Product also keeps with capture off, by exact name. It applies to
 * every Organization. Throws on a name that carries content, credentials or error text, or that
 * the Kit already keeps.
 */
export function defineTextMetadata(
  declared: Readonly<Record<string, TextMetadataRule>>,
): TextMetadata {
  const entries = Object.entries(declared)
  if (entries.length > MAX_DECLARED) throw new TypeError('Too many text metadata names')
  const rules = entries.map(([name, rule]): [string, AcceptText] => {
    const isRefused =
      name !== name.trim() ||
      isSensitiveAttributeKey(name, false) ||
      redactSensitiveText(name) !== name ||
      isContentKey(name) ||
      isErrorTextKey(name)
    if (isRefused) throw new TypeError(`Text metadata cannot declare "${name}"`)
    if (STANDARD_RULES.has(name.toLowerCase())) {
      throw new TypeError(`The Kit already keeps "${name}"`)
    }
    return [name, compileRule(name, rule)]
  })
  return new Map(rules) as unknown as TextMetadata
}

/** The rule for text under a name, or undefined when that text must not be stored. */
export function textRule(name: string, declared?: TextMetadata): AcceptText | undefined {
  return STANDARD_RULES.get(name.toLowerCase()) ?? declared?.get(name)
}
