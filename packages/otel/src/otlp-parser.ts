import {
  type AttributeFragment,
  composeAttributesJson,
  toAttributeFragments,
} from './attributes-json'
import {
  asBoolInt,
  asNumber,
  asString,
  asTokenCount,
  extractToolParams,
  firstString,
  type OtlpLogRecord,
  type OtlpLogsRequest,
  otlpLogsRequestSchema,
  parseUnixNanoToMs,
} from './otlp-schemas'
import { type TextMetadata, textRule } from './privacy/text-metadata'
import { withholdContent } from './privacy/withhold-content'
import type { NewOtelEventRow } from './repos/rows'
import {
  boundStoredText,
  decodeOtlpAttributes,
  type OtlpAnyValueInput,
  type OtlpKeyValueInput,
  REDACTED,
  sanitizeAttributes,
} from './sanitize'
import { spanIdOrNull, traceIdOrNull } from './trace-ids'
import {
  DEFAULT_MAX_ATTRIBUTES_BYTES,
  DEFAULT_MAX_BATCH_RECORDS,
  DEFAULT_MAX_STRING_CHARS,
} from './types'

export { otlpLogsRequestSchema, parseUnixNanoToMs } from './otlp-schemas'

export interface ParseOtlpOptions {
  orgId: string
  receivedAt: number
  captureContent: boolean
  maxBatchRecords?: number
  maxStringChars?: number
  maxAttributesBytes?: number
  /** Text attributes also kept with capture off (`defineTextMetadata`). */
  textMetadata?: TextMetadata
}

export interface ParsedOtlpLogs {
  events: NewOtelEventRow[]
  rejectedCount: number
}

export interface ParseLimits {
  maxBatch: number
  maxString: number
  maxAttrBytes: number
}

/** Resource attributes decoded, sanitized and serialized once, then shared by its records. */
export interface ResourceContext {
  attrs: Record<string, unknown>
  fragments: AttributeFragment[]
  serviceName: string | null
  serviceVersion: string | null
}

/** Each row repeats its resource attributes, so they get a small fixed share of the row cap. */
const RESOURCE_ATTRIBUTES_BUDGET_BYTES = 2048
/** Attributes application alerts select and count log records by; kept first on truncation. */
export const LOG_QUERY_KEYS = ['deployment.environment.name', 'kit.fingerprint', 'kit.runtime']
const EVENT_NAME_RE = /^[A-Za-z0-9._:/-]+$/
const TRACING_DEFAULT_EVENT_NAME_RE = /^event [^\r\n]+\.rs:[0-9]+$/
const MAX_BODY_TEXT_CHARS = 4096
const MAX_COST_USD = 1_000_000_000
const MAX_DURATION_MS = 1_000_000_000_000

export function resolveLimits(options: ParseOtlpOptions): ParseLimits {
  return {
    maxBatch: options.maxBatchRecords ?? DEFAULT_MAX_BATCH_RECORDS,
    maxString: options.maxStringChars ?? DEFAULT_MAX_STRING_CHARS,
    maxAttrBytes: options.maxAttributesBytes ?? DEFAULT_MAX_ATTRIBUTES_BYTES,
  }
}

export function resourceContext(
  attributes: readonly OtlpKeyValueInput[] | null | undefined,
  options: ParseOtlpOptions,
  limits: ParseLimits,
  exempt: readonly string[] = [],
): ResourceContext {
  const attrs = decodeOtlpAttributes(attributes, limits.maxString)
  const sanitized = sanitizeAttributes(attrs, {
    captureContent: options.captureContent,
    maxStringChars: limits.maxString,
  })
  return {
    attrs,
    fragments: toAttributeFragments(
      sanitized,
      Math.min(RESOURCE_ATTRIBUTES_BUDGET_BYTES, limits.maxAttrBytes),
      exempt,
    ),
    serviceName: asString(attrs['service.name'], 256),
    serviceVersion: asString(attrs['service.version'], 128),
  }
}

/**
 * Row attributes: sanitized record attributes over the resource's shared fragments, byte-capped.
 * Validated `structural` members override same-named attributes. On truncation, `keepFirst`
 * attributes are kept first, then `structural` members.
 */
export function rowAttributesJson(
  recordAttrs: Record<string, unknown>,
  resource: ResourceContext,
  options: ParseOtlpOptions,
  limits: ParseLimits,
  priority: { structural?: Record<string, string>; keepFirst?: readonly string[] } = {},
): string {
  const sanitized = sanitizeAttributes(recordAttrs, {
    captureContent: options.captureContent,
    maxStringChars: limits.maxString,
  })
  const selected = composeAttributesJson(
    [resource.fragments, toAttributeFragments(sanitized)],
    limits.maxAttrBytes,
    toAttributeFragments(priority.structural ?? {}),
    priority.keepFirst,
  )
  return options.captureContent ? selected : withholdContent(selected, options.textMetadata)
}

/**
 * The record's validated OTLP trace context as `trace_id` and `span_id` attributes, which
 * `listOtelEvents({ traceId })` reads. Malformed or zero ids are not kept.
 */
function traceLinkAttributes(rec: OtlpLogRecord): Record<string, string> {
  const traceId = traceIdOrNull(rec.traceId)
  if (!traceId) return {}
  const spanId = spanIdOrNull(rec.spanId)
  return spanId ? { trace_id: traceId, span_id: spanId } : { trace_id: traceId }
}

/** Explicit names first; with capture off, `name` only if its rule keeps it, and never the body. */
function resolveEventName(
  rec: OtlpLogRecord,
  recAttrs: Record<string, unknown>,
  captureContent: boolean,
): string {
  const explicit = rec.eventName?.trim()
  const eventName =
    explicit && !TRACING_DEFAULT_EVENT_NAME_RE.test(explicit) ? asString(explicit, 256) : null
  const { name } = recAttrs
  const isKept = captureContent || (typeof name === 'string' && textRule('name')?.(name))
  const named = eventName ?? asString(recAttrs['event.name'], 256) ?? asString(isKept && name, 256)
  if (named) return named
  if (!captureContent) return 'log'
  const bodyStr = asString(rec.body?.stringValue, 256)
  return bodyStr && EVENT_NAME_RE.test(bodyStr) ? bodyStr : 'log'
}

function resolveBodyText(rec: OtlpLogRecord, eventName: string, captureContent: boolean) {
  if (!captureContent) return null
  const raw = typeof rec.body?.stringValue === 'string' ? rec.body.stringValue.trim() : null
  if (!raw || raw === eventName) return null
  return boundStoredText(raw, MAX_BODY_TEXT_CHARS)
}

/** With capture off, a fixed marker keeps the event counted as an error without its text. */
function resolveErrorMessage(recAttrs: Record<string, unknown>, captureContent: boolean) {
  const text = firstString([recAttrs], ['error', 'error.message', 'error_message'], 2048)
  return text === null || captureContent ? text : REDACTED
}

/** Read Codex counters from the unmodified wire value, before bounded attribute decoding. */
function asCodexTokenCount(value: OtlpAnyValueInput | null | undefined): number | null {
  if (!value) return null
  const raw =
    typeof value.stringValue === 'string'
      ? value.stringValue
      : typeof value.boolValue === 'boolean'
        ? value.boolValue
        : typeof value.doubleValue === 'number'
          ? value.doubleValue
          : value.intValue
  if (typeof raw === 'string' && !/^\s*\d+\s*$/.test(raw)) return null
  return asTokenCount(raw)
}

function toEventRow(
  rec: OtlpLogRecord,
  resource: ResourceContext,
  options: ParseOtlpOptions,
  limits: ParseLimits,
): NewOtelEventRow {
  const codexCounts: Record<string, number | null> = {}
  const recAttrs = decodeOtlpAttributes(rec.attributes, limits.maxString, 0, (item) => {
    if (
      item.key === 'input_token_count' ||
      item.key === 'output_token_count' ||
      item.key === 'cached_token_count'
    ) {
      codexCounts[item.key] = asCodexTokenCount(item.value)
    }
  })
  const resAttrs = resource.attrs
  const toolParams = extractToolParams(recAttrs)
  const eventName = resolveEventName(rec, recAttrs, options.captureContent)
  const codexCompleted =
    eventName === 'codex.sse_event' && recAttrs['event.kind'] === 'response.completed'

  return {
    id: `ev_${crypto.randomUUID()}`,
    orgId: options.orgId,
    observedAt:
      parseUnixNanoToMs(rec.timeUnixNano) ??
      parseUnixNanoToMs(rec.observedTimeUnixNano) ??
      options.receivedAt,
    receivedAt: options.receivedAt,
    serviceName: resource.serviceName,
    serviceVersion: resource.serviceVersion,
    eventName,
    severityText: asString(rec.severityText, 64),
    userEmail: firstString([recAttrs, resAttrs], ['user.email', 'user_email'], 320),
    userId: firstString([recAttrs, resAttrs], ['user.id', 'user.account_uuid', 'user_id'], 256),
    sessionId: firstString([recAttrs, resAttrs], ['session.id', 'session_id'], 256),
    promptId: firstString([recAttrs], ['prompt.id', 'prompt_id'], 256),
    toolName: firstString([recAttrs], ['tool_name', 'tool.name'], 256),
    skillName: firstString(
      [recAttrs, toolParams],
      ['tool_parameters.skill_name', 'skill_name', 'skill.name', 'skill'],
      256,
    ),
    commandName: firstString([recAttrs, toolParams], ['command_name', 'command.name'], 256),
    mcpServer: firstString(
      [recAttrs, toolParams],
      ['mcp_server_name', 'tool_parameters.mcp_server_name', 'mcp.server'],
      256,
    ),
    mcpTool: firstString(
      [recAttrs, toolParams],
      ['mcp_tool_name', 'tool_parameters.mcp_tool_name', 'mcp.tool'],
      256,
    ),
    model: firstString([recAttrs, resAttrs], ['model', 'gen_ai.request.model'], 256),
    success: asBoolInt(recAttrs.success),
    decision: firstString([recAttrs], ['decision'], 64),
    durationMs: asNumber(recAttrs.duration_ms ?? recAttrs['duration.ms'], 0, MAX_DURATION_MS),
    costUsd: asNumber(recAttrs.cost_usd ?? recAttrs['cost.usd'], 0, MAX_COST_USD),
    inputTokens:
      asTokenCount(recAttrs.input_tokens) ??
      (codexCompleted ? (codexCounts.input_token_count ?? null) : null),
    outputTokens:
      asTokenCount(recAttrs.output_tokens) ??
      (codexCompleted ? (codexCounts.output_token_count ?? null) : null),
    cacheReadTokens:
      asTokenCount(recAttrs.cache_read_tokens) ??
      (codexCompleted ? (codexCounts.cached_token_count ?? null) : null),
    cacheCreationTokens: asTokenCount(recAttrs.cache_creation_tokens),
    errorType: firstString([recAttrs], ['error_type', 'error.type'], 256),
    errorMessage: resolveErrorMessage(recAttrs, options.captureContent),
    bodyText: resolveBodyText(rec, eventName, options.captureContent),
    attributesJson: rowAttributesJson(recAttrs, resource, options, limits, {
      structural: traceLinkAttributes(rec),
      keepFirst: LOG_QUERY_KEYS,
    }),
  }
}

/** Validate and normalize an OTLP/HTTP JSON `/v1/logs` payload into D1 rows. */
export function parseOtlpLogsRequest(payload: unknown, options: ParseOtlpOptions): ParsedOtlpLogs {
  return normalizeOtlpLogs(otlpLogsRequestSchema.parse(payload), options)
}

/** Normalize validated wire or JSON records, using the same caps and privacy rules. */
export function normalizeOtlpLogs(
  parsed: OtlpLogsRequest,
  options: ParseOtlpOptions,
): ParsedOtlpLogs {
  const limits = resolveLimits(options)
  const events: NewOtelEventRow[] = []
  let rejectedCount = 0

  for (const rl of parsed.resourceLogs ?? []) {
    let resource: ResourceContext | undefined
    for (const sl of rl.scopeLogs ?? []) {
      for (const rec of sl.logRecords ?? []) {
        if (events.length >= limits.maxBatch) {
          rejectedCount += 1
          continue
        }
        resource ??= resourceContext(rl.resource?.attributes, options, limits, LOG_QUERY_KEYS)
        events.push(toEventRow(rec, resource, options, limits))
      }
    }
  }

  return { events, rejectedCount }
}
