import * as z from 'zod'
import { boundStoredText, type OtlpAnyValueInput, type OtlpKeyValueInput } from './sanitize'
import { MAX_TOKEN_COUNT, type OtelAggregationTemporality } from './types'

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

const int64Schema = z.union([z.string(), z.number()]).nullish()
const attributesSchema = z.array(keyValueSchema).nullish()
const resourceSchema = z.object({ attributes: attributesSchema }).nullish()

const logRecordSchema = z.object({
  timeUnixNano: int64Schema,
  observedTimeUnixNano: int64Schema,
  eventName: z.string().nullish(),
  severityText: z.string().nullish(),
  body: anyValueSchema.nullish(),
  attributes: attributesSchema,
})

export type OtlpLogRecord = z.infer<typeof logRecordSchema>

/** ProtoJSON omits empty repeated fields, so `{}` is a valid empty export request. */
export const otlpLogsRequestSchema = z.object({
  resourceLogs: z
    .array(
      z.object({
        resource: resourceSchema,
        scopeLogs: z.array(z.object({ logRecords: z.array(logRecordSchema).nullish() })).nullish(),
      }),
    )
    .nullish(),
})

export type OtlpLogsRequest = z.infer<typeof otlpLogsRequestSchema>

const numberDataPointSchema = z.object({
  startTimeUnixNano: int64Schema,
  timeUnixNano: int64Schema,
  asDouble: z.number().nullish(),
  asInt: int64Schema,
  attributes: attributesSchema,
})

export type OtlpNumberDataPoint = z.infer<typeof numberDataPointSchema>

/** Histogram, exponential histogram and summary points: only `sum` and `count` are stored. */
const distributionDataPointSchema = z.object({
  startTimeUnixNano: int64Schema,
  timeUnixNano: int64Schema,
  sum: z.number().nullish(),
  count: int64Schema,
  attributes: attributesSchema,
})

export type OtlpDistributionDataPoint = z.infer<typeof distributionDataPointSchema>

const temporalitySchema = z.union([z.number(), z.string()]).nullish()

const metricSchema = z.object({
  name: z.string().min(1),
  unit: z.string().nullish(),
  sum: z
    .object({
      dataPoints: z.array(numberDataPointSchema).nullish(),
      aggregationTemporality: temporalitySchema,
      isMonotonic: z.boolean().nullish(),
    })
    .nullish(),
  gauge: z.object({ dataPoints: z.array(numberDataPointSchema).nullish() }).nullish(),
  histogram: z
    .object({
      dataPoints: z.array(distributionDataPointSchema).nullish(),
      aggregationTemporality: temporalitySchema,
    })
    .nullish(),
  exponentialHistogram: z
    .object({
      dataPoints: z.array(distributionDataPointSchema).nullish(),
      aggregationTemporality: temporalitySchema,
    })
    .nullish(),
  summary: z.object({ dataPoints: z.array(distributionDataPointSchema).nullish() }).nullish(),
})

export type OtlpMetric = z.infer<typeof metricSchema>

export const otlpMetricsRequestSchema = z.object({
  resourceMetrics: z
    .array(
      z.object({
        resource: resourceSchema,
        scopeMetrics: z.array(z.object({ metrics: z.array(metricSchema).nullish() })).nullish(),
      }),
    )
    .nullish(),
})

export type OtlpMetricsRequest = z.infer<typeof otlpMetricsRequestSchema>

const enumSchema = z.union([z.number(), z.string()]).nullish()

/** ProtoJSON writes non-finite doubles as strings; trace attributes are validated, never stored. */
export type SpanAnyValueInput = Omit<
  OtlpAnyValueInput,
  'doubleValue' | 'arrayValue' | 'kvlistValue'
> & {
  doubleValue?: number | 'NaN' | 'Infinity' | '-Infinity' | null
  arrayValue?: { values?: SpanAnyValueInput[] | null } | null
  kvlistValue?: { values?: SpanKeyValueInput[] | null } | null
}

export interface SpanKeyValueInput {
  key: string
  value?: SpanAnyValueInput | null
}

const spanAnyValueSchema: z.ZodType<SpanAnyValueInput> = z.lazy(() =>
  z.object({
    stringValue: z.string().nullish(),
    boolValue: z.boolean().nullish(),
    intValue: z.union([z.string(), z.number()]).nullish(),
    doubleValue: z.union([z.number(), z.enum(['NaN', 'Infinity', '-Infinity'])]).nullish(),
    bytesValue: z.string().nullish(),
    arrayValue: z.object({ values: z.array(spanAnyValueSchema).nullish() }).nullish(),
    kvlistValue: z.object({ values: z.array(spanKeyValueSchema).nullish() }).nullish(),
  }),
)

const spanKeyValueSchema: z.ZodType<SpanKeyValueInput> = z.object({
  key: z.string(),
  value: spanAnyValueSchema.nullish(),
})

const spanAttributesSchema = z.array(spanKeyValueSchema).nullish()
const countSchema = z.number().nullish()

/**
 * Every known span field is type-checked like the binary decoder does; only structural fields
 * are read, and names, messages, events and links are dropped after validation.
 */
const spanSchema = z.object({
  traceId: z.string().nullish(),
  spanId: z.string().nullish(),
  traceState: z.string().nullish(),
  parentSpanId: z.string().nullish(),
  flags: countSchema,
  name: z.string().nullish(),
  kind: enumSchema,
  startTimeUnixNano: int64Schema,
  endTimeUnixNano: int64Schema,
  attributes: spanAttributesSchema,
  droppedAttributesCount: countSchema,
  events: z
    .array(
      z.object({
        timeUnixNano: int64Schema,
        name: z.string().nullish(),
        attributes: spanAttributesSchema,
        droppedAttributesCount: countSchema,
      }),
    )
    .nullish(),
  droppedEventsCount: countSchema,
  links: z
    .array(
      z.object({
        traceId: z.string().nullish(),
        spanId: z.string().nullish(),
        traceState: z.string().nullish(),
        attributes: spanAttributesSchema,
        droppedAttributesCount: countSchema,
        flags: countSchema,
      }),
    )
    .nullish(),
  droppedLinksCount: countSchema,
  status: z.object({ message: z.string().nullish(), code: enumSchema }).nullish(),
})

export type OtlpSpan = z.infer<typeof spanSchema>

const spanScopeSchema = z
  .object({
    name: z.string().nullish(),
    version: z.string().nullish(),
    attributes: spanAttributesSchema,
    droppedAttributesCount: countSchema,
  })
  .nullish()

export const otlpTracesRequestSchema = z.object({
  resourceSpans: z
    .array(
      z.object({
        resource: z
          .object({ attributes: spanAttributesSchema, droppedAttributesCount: countSchema })
          .nullish(),
        scopeSpans: z
          .array(
            z.object({
              scope: spanScopeSchema,
              spans: z.array(spanSchema).nullish(),
              schemaUrl: z.string().nullish(),
            }),
          )
          .nullish(),
        schemaUrl: z.string().nullish(),
      }),
    )
    .nullish(),
})

export type OtlpTracesRequest = z.infer<typeof otlpTracesRequestSchema>

/**
 * Convert an OTLP nanosecond timestamp (string or number) to epoch ms. Returns null when absent,
 * zero (OTLP "unknown"), malformed or out of the safe range.
 */
export function parseUnixNanoToMs(raw: string | number | null | undefined): number | null {
  if (raw === null || raw === undefined) return null
  const str = typeof raw === 'number' ? Math.trunc(raw).toString() : raw.trim()
  if (str.length > 20 || !/^\d+$/.test(str)) return null
  const ms = Number(BigInt(str) / 1_000_000n)
  return ms > 0 && ms <= MAX_SAFE_EPOCH_MS ? ms : null
}

/** Parse an int64 field exactly; values outside the safe integer range are rejected (null). */
export function parseInt64(raw: string | number | null | undefined): number | null {
  if (typeof raw === 'number') return Number.isSafeInteger(raw) ? raw : null
  if (typeof raw !== 'string' || !/^-?\d+$/.test(raw.trim())) return null
  const parsed = Number(raw.trim())
  return Number.isSafeInteger(parsed) ? parsed : null
}

export function parseTemporality(
  raw: string | number | null | undefined,
): OtelAggregationTemporality | null {
  if (raw === 1 || raw === 'AGGREGATION_TEMPORALITY_DELTA') return 'delta'
  if (raw === 2 || raw === 'AGGREGATION_TEMPORALITY_CUMULATIVE') return 'cumulative'
  return null
}

/** A trimmed, credential-redacted and bounded string for a normalized column, or null. */
export function asString(value: unknown, maxChars: number): string | null {
  if (typeof value !== 'string') return null
  const stored = boundStoredText(value.trim(), maxChars)
  return stored.length > 0 ? stored : null
}

/** A finite number within `[min, max]`, from a number or numeric string; otherwise null. */
export function asNumber(value: unknown, min: number, max: number): number | null {
  const num =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
        ? Number(value)
        : Number.NaN
  return Number.isFinite(num) && num >= min && num <= max ? num : null
}

/** A token counter: a non-negative integer up to `MAX_TOKEN_COUNT`, never rounded. */
export function asTokenCount(value: unknown): number | null {
  const num = asNumber(value, 0, MAX_TOKEN_COUNT)
  return num !== null && Number.isInteger(num) ? num : null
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

/** `tool_parameters` as an object: OTLP kvlist and JSON strings are both decoded upstream. */
export function extractToolParams(attrs: Record<string, unknown>): Record<string, unknown> {
  const raw = attrs.tool_parameters
  return raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {}
}
