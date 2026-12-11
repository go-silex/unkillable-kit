import * as z from 'zod'
import { cleanBoundedString, type OtlpAnyValueInput, type OtlpKeyValueInput } from './sanitize'

const MAX_SAFE_EPOCH_MS = 9_007_199_254_740_991

const anyValueSchema: z.ZodType<OtlpAnyValueInput> = z.lazy(() =>
  z.object({
    stringValue: z.string().nullish(),
    boolValue: z.boolean().nullish(),
    intValue: z.union([z.string(), z.number()]).nullish(),
    doubleValue: z.number().nullish(),
    bytesValue: z.string().nullish(),
    arrayValue: z.object({ values: z.array(anyValueSchema).nullish() }).nullish(),
    kvlistValue: z.object({ values: z.array(keyValueSchema).nullish() }).nullish(),
  }),
)

const keyValueSchema: z.ZodType<OtlpKeyValueInput> = z.object({
  key: z.string(),
  value: anyValueSchema.nullish(),
})

const resourceSchema = z.object({ attributes: z.array(keyValueSchema).nullish() }).nullish()

const logRecordSchema = z.object({
  timeUnixNano: z.union([z.string(), z.number()]).nullish(),
  observedTimeUnixNano: z.union([z.string(), z.number()]).nullish(),
  severityText: z.string().nullish(),
  body: anyValueSchema.nullish(),
  attributes: z.array(keyValueSchema).nullish(),
})

export type OtlpLogRecord = z.infer<typeof logRecordSchema>

export const otlpLogsRequestSchema = z.object({
  resourceLogs: z.array(
    z.object({
      resource: resourceSchema,
      scopeLogs: z.array(z.object({ logRecords: z.array(logRecordSchema).nullish() })).nullish(),
    }),
  ),
})

const numberDataPointSchema = z.object({
  timeUnixNano: z.union([z.string(), z.number()]).nullish(),
  asDouble: z.number().nullish(),
  asInt: z.union([z.string(), z.number()]).nullish(),
  attributes: z.array(keyValueSchema).nullish(),
})

const histogramDataPointSchema = z.object({
  timeUnixNano: z.union([z.string(), z.number()]).nullish(),
  sum: z.number().nullish(),
  count: z.union([z.string(), z.number()]).nullish(),
  attributes: z.array(keyValueSchema).nullish(),
})

const metricSchema = z.object({
  name: z.string().min(1),
  unit: z.string().nullish(),
  sum: z.object({ dataPoints: z.array(numberDataPointSchema).nullish() }).nullish(),
  gauge: z.object({ dataPoints: z.array(numberDataPointSchema).nullish() }).nullish(),
  histogram: z.object({ dataPoints: z.array(histogramDataPointSchema).nullish() }).nullish(),
})

export type OtlpMetric = z.infer<typeof metricSchema>

export const otlpMetricsRequestSchema = z.object({
  resourceMetrics: z.array(
    z.object({
      resource: resourceSchema,
      scopeMetrics: z.array(z.object({ metrics: z.array(metricSchema).nullish() })).nullish(),
    }),
  ),
})

/** Convert an OTLP nanosecond timestamp (string or number) to a safe integer epoch ms. */
export function parseUnixNanoToMs(
  raw: string | number | null | undefined,
  fallbackMs: number,
): number {
  if (raw === null || raw === undefined || raw === '') return fallbackMs
  try {
    const str = typeof raw === 'number' ? Math.trunc(raw).toString() : raw.trim()
    if (!/^\d+$/.test(str)) return fallbackMs
    const ms = Number(BigInt(str) / 1_000_000n)
    if (!Number.isSafeInteger(ms) || ms <= 0 || ms > MAX_SAFE_EPOCH_MS) return fallbackMs
    return ms
  } catch {
    return fallbackMs
  }
}

export function asString(value: unknown, maxChars: number): string | null {
  if (typeof value !== 'string') return null
  const cleaned = cleanBoundedString(value.trim(), maxChars)
  return cleaned.length > 0 ? cleaned : null
}

export function asNumber(value: unknown, min = 0): number | null {
  const num =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
        ? Number(value)
        : Number.NaN
  return Number.isFinite(num) && num >= min ? num : null
}

export function asNonNegInt(value: unknown): number | null {
  const num = asNumber(value, 0)
  return num === null ? null : Math.trunc(num)
}

export function asBoolInt(value: unknown): number | null {
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'string') {
    const low = value.trim().toLowerCase()
    if (low === 'true' || low === '1') return 1
    if (low === 'false' || low === '0') return 0
  }
  return null
}

/** Decode nested `tool_parameters` whether encoded as OTLP kvlist or JSON string. */
export function extractToolParams(attrs: Record<string, unknown>): Record<string, unknown> {
  const raw = attrs.tool_parameters
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>
  }
  if (typeof raw === 'string' && raw.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(raw) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch {
      return {}
    }
  }
  return {}
}
