import * as z from 'zod'
import { int64Schema } from './otlp-schemas'
import type { OtlpAnyValueInput } from './sanitize'

/** ProtoJSON writes non-finite doubles as strings; trace attributes are validated, never stored. */
export type SpanAnyValueInput = Omit<
  OtlpAnyValueInput,
  'doubleValue' | 'arrayValue' | 'kvlistValue'
> & {
  doubleValue?: number | string | null
  arrayValue?: { values?: SpanAnyValueInput[] | null } | null
  kvlistValue?: { values?: SpanKeyValueInput[] | null } | null
}

export interface SpanKeyValueInput {
  key: string
  value?: SpanAnyValueInput | null
}

/**
 * ProtoJSON forms of each proto scalar type used by trace.proto
 * (https://protobuf.dev/programming-guides/json/): integers as a JSON number or a decimal string, doubles as a number, a numeric string or a non-finite
 * name, enums as a number or a name. Every trace JSON field is built from these.
 */
const MAX_UINT32 = 4_294_967_295
const protoJson = {
  string: z.string().nullish(),
  bytes: z.string().nullish(),
  bool: z.boolean().nullish(),
  int64: z.union([z.number().int(), z.string().regex(/^-?\d+$/)]).nullish(),
  fixed64: z.union([z.number().int().min(0), z.string().regex(/^\d{1,20}$/)]).nullish(),
  uint32: z
    .union([
      z.number().int().min(0).max(MAX_UINT32),
      z
        .string()
        .regex(/^\d{1,10}$/)
        .refine((value) => Number(value) <= MAX_UINT32),
    ])
    .nullish(),
  double: z
    .union([
      z.number(),
      z.enum(['NaN', 'Infinity', '-Infinity']),
      z.string().regex(/^-?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/),
    ])
    .nullish(),
  enum: z.union([z.number().int(), z.string()]).nullish(),
}

const spanAnyValueSchema: z.ZodType<SpanAnyValueInput> = z.lazy(() =>
  z.object({
    stringValue: protoJson.string,
    boolValue: protoJson.bool,
    intValue: protoJson.int64,
    doubleValue: protoJson.double,
    bytesValue: protoJson.bytes,
    arrayValue: z.object({ values: z.array(spanAnyValueSchema).nullish() }).nullish(),
    kvlistValue: z.object({ values: z.array(spanKeyValueSchema).nullish() }).nullish(),
  }),
)

const spanKeyValueSchema: z.ZodType<SpanKeyValueInput> = z.object({
  key: z.string(),
  value: spanAnyValueSchema.nullish(),
})

const spanAttributesSchema = z.array(spanKeyValueSchema).nullish()

/**
 * Every known span field is type-checked like the binary decoder does; only structural fields
 * are read, and names, messages, events and links are dropped after validation. Span ids stay
 * plain strings and span times accept any int64 form so a bad value rejects only that span.
 */
const spanSchema = z.object({
  traceId: protoJson.bytes,
  spanId: protoJson.bytes,
  traceState: protoJson.string,
  parentSpanId: protoJson.bytes,
  flags: protoJson.uint32,
  name: protoJson.string,
  kind: protoJson.enum,
  startTimeUnixNano: int64Schema,
  endTimeUnixNano: int64Schema,
  attributes: spanAttributesSchema,
  droppedAttributesCount: protoJson.uint32,
  events: z
    .array(
      z.object({
        timeUnixNano: protoJson.fixed64,
        name: protoJson.string,
        attributes: spanAttributesSchema,
        droppedAttributesCount: protoJson.uint32,
      }),
    )
    .nullish(),
  droppedEventsCount: protoJson.uint32,
  links: z
    .array(
      z.object({
        traceId: protoJson.bytes,
        spanId: protoJson.bytes,
        traceState: protoJson.string,
        attributes: spanAttributesSchema,
        droppedAttributesCount: protoJson.uint32,
        flags: protoJson.uint32,
      }),
    )
    .nullish(),
  droppedLinksCount: protoJson.uint32,
  status: z.object({ message: protoJson.string, code: protoJson.enum }).nullish(),
})

export type OtlpSpan = z.infer<typeof spanSchema>

const spanScopeSchema = z
  .object({
    name: protoJson.string,
    version: protoJson.string,
    attributes: spanAttributesSchema,
    droppedAttributesCount: protoJson.uint32,
  })
  .nullish()

export const otlpTracesRequestSchema = z.object({
  resourceSpans: z
    .array(
      z.object({
        resource: z
          .object({ attributes: spanAttributesSchema, droppedAttributesCount: protoJson.uint32 })
          .nullish(),
        scopeSpans: z
          .array(
            z.object({
              scope: spanScopeSchema,
              spans: z.array(spanSchema).nullish(),
              schemaUrl: protoJson.string,
            }),
          )
          .nullish(),
        schemaUrl: protoJson.string,
      }),
    )
    .nullish(),
})

export type OtlpTracesRequest = z.infer<typeof otlpTracesRequestSchema>
