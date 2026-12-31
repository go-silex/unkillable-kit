import { asString, type OtlpLogRecord } from './otlp-schemas'
import { textRule } from './privacy/text-metadata'

const EVENT_NAME_RE = /^[A-Za-z0-9._:/-]+$/
const TRACING_DEFAULT_EVENT_NAME_RE = /^event [^\r\n]+\.rs:[0-9]+$/

export interface EventName {
  /** The name to store and to show `select` rules. */
  stored: string
  /** The name as sent, for in-memory classification only: it may hold text `stored` withholds. */
  sent: string
}

/**
 * Explicit event metadata first. With content capture off, the generic `name` attribute names the
 * stored event only when its privacy rule accepts the whole value, and the body never does.
 */
export function resolveEventName(
  rec: OtlpLogRecord,
  recAttrs: Record<string, unknown>,
  captureContent: boolean,
): EventName {
  const explicit = rec.eventName?.trim()
  const eventName =
    explicit && !TRACING_DEFAULT_EVENT_NAME_RE.test(explicit) ? asString(explicit, 256) : null
  const named = eventName ?? asString(recAttrs['event.name'], 256)
  if (named) return { stored: named, sent: named }

  const { name } = recAttrs
  const alias = asString(name, 256)
  if (alias) {
    const isKept = captureContent || (typeof name === 'string' && textRule('name')?.(name))
    return { stored: isKept ? alias : 'log', sent: alias }
  }

  const body = captureContent ? asString(rec.body?.stringValue, 256) : null
  const fallback = body && EVENT_NAME_RE.test(body) ? body : 'log'
  return { stored: fallback, sent: fallback }
}
