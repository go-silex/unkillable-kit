/** OTLP span encoding, the browser span relay contract and the isolate's trace exporter. */
import * as z from 'zod'
import { acknowledgment } from './acknowledgment'
import { readBoundedText } from './intake'
import { resourceAttributes, type ServiceAttribution, stringAttribute } from './otlp-export'
import {
  BROWSER_SPANS_MAX,
  BROWSER_SPANS_MAX_BYTES,
  type BrowserSpan,
  HTTP_METHODS,
  isSpanId,
  isTraceId,
  MAX_BROWSER_SPAN_AGE_MS,
  MAX_BROWSER_SPAN_DURATION_MS,
} from './trace-context'

export type TraceDropReason =
  | 'span_limit'
  | 'late_span'
  | 'rate_limited'
  | 'overloaded'
  | 'too_large'
  | 'export_failed'
  | 'export_rejected'

export const SPAN_KIND_SERVER = 2
export const SPAN_KIND_CLIENT = 3
export const STATUS_UNSET = 0
export const STATUS_ERROR = 2

export interface OtlpSpan {
  traceId: string
  spanId: string
  parentSpanId?: string
  name: string
  kind: number
  startTimeUnixNano: string
  endTimeUnixNano: string
  status: { code: number }
  attributes: Array<{ key: string; value: Record<string, unknown> }>
}

const browserSpanSchema = z.strictObject({
  spans: z
    .array(
      z.strictObject({
        traceId: z.string().refine(isTraceId),
        spanId: z.string().refine(isSpanId),
        method: z.enum(HTTP_METHODS),
        status: z.union([z.literal(0), z.number().int().min(100).max(599)]),
        durationMs: z.number().int().min(0).max(MAX_BROWSER_SPAN_DURATION_MS),
        ageMs: z.number().int().min(0).max(MAX_BROWSER_SPAN_AGE_MS),
      }),
    )
    .min(1)
    .max(BROWSER_SPANS_MAX),
})

export function nanos(ms: number): string {
  return `${BigInt(Math.trunc(ms * 1000)) * 1000n}`
}

export function httpAttributes(method: string, status: number): OtlpSpan['attributes'] {
  const attributes: OtlpSpan['attributes'] = [stringAttribute('http.request.method', method)]
  if (status >= 100) {
    attributes.push({ key: 'http.response.status_code', value: { intValue: String(status) } })
  }
  return attributes
}

type ParsedBrowserSpans =
  | { outcome: 'parsed'; spans: BrowserSpan[] }
  | { outcome: 'unsupported_media_type' | 'too_large' | 'invalid' }

export async function parseBrowserSpans(request: Request): Promise<ParsedBrowserSpans> {
  const contentType = request.headers.get('content-type') ?? ''
  if (!/^application\/json\s*(?:;|$)/i.test(contentType)) {
    return { outcome: 'unsupported_media_type' }
  }
  try {
    const text = await readBoundedText(request, BROWSER_SPANS_MAX_BYTES)
    if (text === null) return { outcome: 'too_large' }
    const result = browserSpanSchema.safeParse(JSON.parse(text))
    return result.success ? { outcome: 'parsed', spans: result.data.spans } : { outcome: 'invalid' }
  } catch {
    return { outcome: 'invalid' }
  }
}

/** A relayed browser span on the server's clock: it ended `ageMs` before `nowMs`. */
export function browserOtlpSpan(span: BrowserSpan, nowMs: number): OtlpSpan {
  const endMs = nowMs - span.ageMs
  return {
    traceId: span.traceId,
    spanId: span.spanId,
    name: 'http.client',
    kind: SPAN_KIND_CLIENT,
    startTimeUnixNano: nanos(endMs - span.durationMs),
    endTimeUnixNano: nanos(endMs),
    status: { code: span.status === 0 || span.status >= 400 ? STATUS_ERROR : STATUS_UNSET },
    attributes: httpAttributes(span.method, span.status),
  }
}

/** Settings the exporter reads; the tracer's resolved options extend them. */
export interface ExportSettings {
  endpoint: string
  ingestKey: string
  environment: string
  fetch: typeof fetch
  maxExportBytes: number
  timeoutMs: number
  maxInFlight: number
  onDrop: ((reason: TraceDropReason) => void) | undefined
}

/** The isolate's exporter: shared export slots, byte cap, timeout and acknowledgment. */
export class TraceExporter<O extends ExportSettings = ExportSettings> {
  private inFlight = 0
  private readonly encoder = new TextEncoder()

  constructor(readonly options: O) {}

  drop(reason: TraceDropReason): void {
    try {
      this.options.onDrop?.(reason)
    } catch {
      // A failing drop hook must not break the request.
    }
  }

  /** Reserve one export slot synchronously; `deliver` releases it. */
  reserve(): boolean {
    if (this.inFlight >= this.options.maxInFlight) {
      this.drop('overloaded')
      return false
    }
    this.inFlight += 1
    return true
  }

  /**
   * Export one batch in a reserved slot. Never rejects and resolves by `timeoutMs`; the slot
   * stays taken until the transport itself settles, so `maxInFlight` bounds real requests.
   */
  async deliver(resource: ServiceAttribution, spans: readonly OtlpSpan[]): Promise<void> {
    const { endpoint, ingestKey, environment, maxExportBytes, timeoutMs } = this.options
    let slotHeld = true
    try {
      const body = JSON.stringify({
        resourceSpans: [
          {
            resource: { attributes: resourceAttributes(resource, environment) },
            scopeSpans: [{ scope: { name: '@kit/observability' }, spans }],
          },
        ],
      })
      if (this.encoder.encode(body).byteLength > maxExportBytes) {
        this.drop('too_large')
        return
      }
      const controller = new AbortController()
      const send = async () => {
        const response = await this.options.fetch(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${ingestKey}` },
          body,
          redirect: 'manual',
          signal: controller.signal,
        })
        return acknowledgment(response, 'rejectedSpans')
      }
      // The deadline holds even when a transport ignores the abort signal.
      let timer: ReturnType<typeof setTimeout> | undefined
      const deadline = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => {
          controller.abort()
          resolve('timeout')
        }, timeoutMs)
      })
      const sending = send()
      slotHeld = false
      sending
        .finally(() => {
          this.inFlight -= 1
        })
        .catch(() => undefined)
      try {
        const dropped = await Promise.race([sending, deadline])
        if (dropped === 'timeout') this.drop('export_failed')
        else if (dropped) this.drop(dropped)
      } finally {
        clearTimeout(timer)
      }
    } catch {
      this.drop('export_failed')
    } finally {
      if (slotHeld) this.inFlight -= 1
    }
  }
}
