import * as z from 'zod'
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
 * JSON kinds of trace fields. Numeric fields accept a number or a string, the two ProtoJSON
 * spellings (https://protobuf.dev/programming-guides/json/): fields the projection reads (times,
 * kind, status code, HTTP attributes) are checked span by span during normalization, and the
 * other fields are dropped, so their exact numeric form can never reject a batch.
 */
const protoJson = {
  string: z.string().nullish(),
  bytes: z.string().nullish(),
  bool: z.boolean().nullish(),
  number: z.union([z.number(), z.string()]).nullish(),
}

const spanAnyValueSchema: z.ZodType<SpanAnyValueInput> = z.lazy(() =>
  z.object({
    stringValue: protoJson.string,
    boolValue: protoJson.bool,
    intValue: protoJson.number,
    doubleValue: protoJson.number,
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
 * are read, and names, messages, events and links are dropped after validation.
 */
const spanSchema = z.object({
  traceId: protoJson.bytes,
  spanId: protoJson.bytes,
  traceState: protoJson.string,
  parentSpanId: protoJson.bytes,
  flags: protoJson.number,
  name: protoJson.string,
  kind: protoJson.number,
  startTimeUnixNano: protoJson.number,
  endTimeUnixNano: protoJson.number,
  attributes: spanAttributesSchema,
  droppedAttributesCount: protoJson.number,
  events: z
    .array(
      z.object({
        timeUnixNano: protoJson.number,
        name: protoJson.string,
        attributes: spanAttributesSchema,
        droppedAttributesCount: protoJson.number,
      }),
    )
    .nullish(),
  droppedEventsCount: protoJson.number,
  links: z
    .array(
      z.object({
        traceId: protoJson.bytes,
        spanId: protoJson.bytes,
        traceState: protoJson.string,
        attributes: spanAttributesSchema,
        droppedAttributesCount: protoJson.number,
        flags: protoJson.number,
      }),
    )
    .nullish(),
  droppedLinksCount: protoJson.number,
  status: z.object({ message: protoJson.string, code: protoJson.number }).nullish(),
})

export type OtlpSpan = z.infer<typeof spanSchema>

const spanScopeSchema = z
  .object({
    name: protoJson.string,
    version: protoJson.string,
    attributes: spanAttributesSchema,
    droppedAttributesCount: protoJson.number,
  })
  .nullish()

export const otlpTracesRequestSchema = z.object({
  resourceSpans: z
    .array(
      z.object({
        resource: z
          .object({ attributes: spanAttributesSchema, droppedAttributesCount: protoJson.number })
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
