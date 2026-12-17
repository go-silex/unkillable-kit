export type Scalar =
  | 'string'
  | 'bool'
  | 'int64'
  | 'enum'
  | 'uint'
  | 'fixed64'
  | 'sfixed64'
  | 'double'
  | 'fixed32'
  | 'bytes'
  | 'hex'
  | 'packed64'
  | 'packedVarint'
export type Shape = Readonly<Partial<Record<number, Field>>>
type ValueType = Scalar | (() => Shape)
export interface Field {
  readonly type: ValueType
  readonly key?: string
  readonly many?: true
  readonly choice?: true
}

const field = (type: ValueType, key?: string): Field => ({ type, key })
const repeated = (type: () => Shape, key: string): Field => ({ type, key, many: true })
const choice = (type: ValueType, key?: string): Field => ({ type, key, choice: true })

// OTLP v1.12 logs/metrics/trace field numbers. Unnamed fields are validated but never retained.
// https://github.com/open-telemetry/opentelemetry-proto/tree/v1.12.0/opentelemetry/proto
const anyValue: Shape = {
  1: choice('string', 'stringValue'),
  2: choice('bool', 'boolValue'),
  3: choice('int64', 'intValue'),
  4: choice('double', 'doubleValue'),
  5: choice(() => arrayValue, 'arrayValue'),
  6: choice(() => keyValueList, 'kvlistValue'),
  7: choice('bytes', 'bytesValue'),
  8: choice('enum'),
}
const keyValue: Shape = {
  1: field('string', 'key'),
  2: field(() => anyValue, 'value'),
  3: field('uint'),
}
const arrayValue: Shape = { 1: repeated(() => anyValue, 'values') }
const keyValueList: Shape = { 1: repeated(() => keyValue, 'values') }
const entityRef: Shape = {
  1: field('string'),
  2: field('string'),
  3: field('string'),
  4: field('string'),
}
const resource: Shape = {
  1: repeated(() => keyValue, 'attributes'),
  2: field('uint'),
  3: field(() => entityRef),
}
const scope: Shape = {
  1: field('string'),
  2: field('string'),
  3: field(() => keyValue),
  4: field('uint'),
}

const logRecord: Shape = {
  1: field('fixed64', 'timeUnixNano'),
  2: field('enum'),
  3: field('string', 'severityText'),
  5: field(() => anyValue, 'body'),
  6: repeated(() => keyValue, 'attributes'),
  7: field('uint'),
  8: field('fixed32'),
  9: field('hex', 'traceId'),
  10: field('hex', 'spanId'),
  11: field('fixed64', 'observedTimeUnixNano'),
  12: field('string', 'eventName'),
}

const exemplar: Shape = {
  2: field('fixed64'),
  3: field('double'),
  4: field('bytes'),
  5: field('bytes'),
  6: field('sfixed64'),
  7: field(() => keyValue),
}
const times: Shape = {
  2: field('fixed64', 'startTimeUnixNano'),
  3: field('fixed64', 'timeUnixNano'),
}
const numberPoint: Shape = {
  ...times,
  4: choice('double', 'asDouble'),
  5: field(() => exemplar),
  6: choice('sfixed64', 'asInt'),
  7: repeated(() => keyValue, 'attributes'),
  8: field('uint'),
}
const distributionFields: Shape = {
  ...times,
  4: field('fixed64', 'count'),
  5: field('double', 'sum'),
}
const histogramPoint: Shape = {
  ...distributionFields,
  6: field('packed64'),
  7: field('packed64'),
  8: field(() => exemplar),
  9: repeated(() => keyValue, 'attributes'),
  10: field('uint'),
  11: field('double'),
  12: field('double'),
}
const buckets: Shape = { 1: field('uint'), 2: field('packedVarint') }
const exponentialHistogramPoint: Shape = {
  ...distributionFields,
  1: repeated(() => keyValue, 'attributes'),
  6: field('uint'),
  7: field('fixed64'),
  8: field(() => buckets),
  9: field(() => buckets),
  10: field('uint'),
  11: field(() => exemplar),
  12: field('double'),
  13: field('double'),
  14: field('double'),
}
const quantile: Shape = { 1: field('double'), 2: field('double') }
const summaryPoint: Shape = {
  ...distributionFields,
  6: field(() => quantile),
  7: repeated(() => keyValue, 'attributes'),
  8: field('uint'),
}

const gauge: Shape = { 1: repeated(() => numberPoint, 'dataPoints') }
const temporality = field('enum', 'aggregationTemporality')
const sum: Shape = { ...gauge, 2: temporality, 3: field('bool', 'isMonotonic') }
const histogram: Shape = { 1: repeated(() => histogramPoint, 'dataPoints'), 2: temporality }
const exponentialHistogram: Shape = {
  1: repeated(() => exponentialHistogramPoint, 'dataPoints'),
  2: temporality,
}
const summary: Shape = { 1: repeated(() => summaryPoint, 'dataPoints') }
export const metric: Shape = {
  1: field('string', 'name'),
  2: field('string'),
  3: field('string', 'unit'),
  5: choice(() => gauge, 'gauge'),
  7: choice(() => sum, 'sum'),
  9: choice(() => histogram, 'histogram'),
  10: choice(() => exponentialHistogram, 'exponentialHistogram'),
  11: choice(() => summary, 'summary'),
  12: field(() => keyValue),
}

const status: Shape = { 2: field('string'), 3: field('enum', 'code') }
const spanEvent: Shape = {
  1: field('fixed64'),
  2: field('string'),
  3: field(() => keyValue),
  4: field('uint'),
}
const spanLink: Shape = {
  1: field('bytes'),
  2: field('bytes'),
  3: field('string'),
  4: field(() => keyValue),
  5: field('uint'),
  6: field('fixed32'),
}
// Span names (5), trace state, events, links and the status message are validated, never kept.
const span: Shape = {
  1: field('hex', 'traceId'),
  2: field('hex', 'spanId'),
  3: field('string'),
  4: field('hex', 'parentSpanId'),
  5: field('string'),
  6: field('enum', 'kind'),
  7: field('fixed64', 'startTimeUnixNano'),
  8: field('fixed64', 'endTimeUnixNano'),
  9: repeated(() => keyValue, 'attributes'),
  10: field('uint'),
  11: field(() => spanEvent),
  12: field('uint'),
  13: field(() => spanLink),
  14: field('uint'),
  15: field(() => status, 'status'),
  16: field('fixed32'),
  17: field('string'),
}

function envelope(signal: 'Logs' | 'Metrics' | 'Spans', record: string, shape: Shape): Shape {
  const scoped: Shape = {
    1: field(() => scope),
    2: repeated(() => shape, record),
    3: field('string'),
  }
  const grouped: Shape = {
    1: field(() => resource, 'resource'),
    2: repeated(() => scoped, `scope${signal}`),
    3: field('string'),
  }
  return { 1: repeated(() => grouped, `resource${signal}`) }
}
export const logs = envelope('Logs', 'logRecords', logRecord)
export const metrics = envelope('Metrics', 'metrics', metric)
export const traces = envelope('Spans', 'spans', span)
