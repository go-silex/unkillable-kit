import { normalizeOtlpMetrics, type ParsedOtlpMetrics } from './otlp-metrics'
import { normalizeOtlpLogs, type ParsedOtlpLogs, type ParseOtlpOptions } from './otlp-parser'
import {
  type Field,
  logs,
  metric,
  metrics,
  type Scalar,
  type Shape,
  traces,
} from './otlp-protobuf-shapes'
import type { OtlpLogsRequest, OtlpMetricsRequest } from './otlp-schemas'
import type { OtlpTracesRequest } from './otlp-trace-schemas'
import {
  normalizeOtlpTraces,
  type ParsedOtlpTraces,
  type ParseOtlpTracesOptions,
} from './otlp-traces'
import { InvalidProtobufError, MAX_PROTOBUF_DEPTH, ProtobufReader, WireType } from './protobuf-wire'
import type { NewOtelMetricRow } from './repos/rows'

interface Message {
  [field: string]: string | boolean | number | Message | Message[]
}

const scalarWire: Readonly<Record<Scalar, WireType>> = {
  string: WireType.LengthDelimited,
  bool: WireType.Varint,
  int64: WireType.Varint,
  enum: WireType.Varint,
  uint: WireType.Varint,
  fixed64: WireType.Fixed64,
  sfixed64: WireType.Fixed64,
  double: WireType.Fixed64,
  fixed32: WireType.Fixed32,
  bytes: WireType.LengthDelimited,
  hex: WireType.LengthDelimited,
  packed64: WireType.Fixed64,
  packedVarint: WireType.Varint,
}

function base64(bytes: Uint8Array): string {
  // A multiple of three avoids padding between chunks and keeps the spread bounded.
  const chunkSize = 12_288
  let encoded = ''
  for (let i = 0; i < bytes.length; i += chunkSize) {
    encoded += btoa(String.fromCharCode(...bytes.subarray(i, i + chunkSize)))
  }
  return encoded
}

/** OTLP/JSON encodes trace and span ids as hex, not base64. */
function hex(bytes: Uint8Array): string {
  let encoded = ''
  for (const byte of bytes) encoded += byte.toString(16).padStart(2, '0')
  return encoded
}

function skipPacked(r: ProtobufReader, end: number, type: Scalar): boolean {
  if (type === 'packed64') {
    if (r.bytes(end).byteLength % 8 !== 0) throw new InvalidProtobufError()
    return true
  }
  if (type === 'packedVarint') {
    const packedEnd = r.bytesEnd(end)
    while (r.offset < packedEnd) r.skipVarint(packedEnd)
    return true
  }
  return false
}

function readScalar(r: ProtobufReader, end: number, tag: number, type: Scalar, retain: boolean) {
  const wire = tag & 7
  if (wire === WireType.LengthDelimited && skipPacked(r, end, type)) return
  if (wire !== scalarWire[type]) throw new InvalidProtobufError()
  if (type === 'string') {
    const text = r.string(end)
    return retain ? text : undefined
  }
  if (!retain) {
    r.skip(tag, end, 0)
    return
  }
  switch (type) {
    case 'bytes':
      return base64(r.bytes(end))
    case 'hex':
      return hex(r.bytes(end))
    case 'bool':
      return r.varint(end) !== 0n
    case 'int64':
      return BigInt.asIntN(64, r.varint(end)).toString()
    case 'enum':
      return Number(BigInt.asIntN(32, r.varint(end)))
    case 'fixed64':
      return r.fixed64(end).toString()
    case 'sfixed64':
      return r.fixed64(end, true).toString()
    case 'double':
      return r.double(end)
  }
}

function previousChoice(shape: Shape, into: Message) {
  for (const field of Object.values(shape)) {
    if (field?.choice && field.key !== undefined && into[field.key] !== undefined) return field.key
  }
}

function readField(
  r: ProtobufReader,
  end: number,
  tag: number,
  field: Field,
  depth: number,
  into?: Message,
): void {
  const { type, key, many } = field
  if (typeof type !== 'function') {
    const value = readScalar(r, end, tag, type, Boolean(into && key))
    if (into && key && value !== undefined) into[key] = value
    return
  }

  if ((tag & 7) !== WireType.LengthDelimited) throw new InvalidProtobufError()
  const childEnd = r.bytesEnd(end)
  const childShape = type()
  if (!(into && key)) {
    project(r, childEnd, childShape, depth + 1)
    return
  }
  if (many) {
    const child: Message = {}
    project(r, childEnd, childShape, depth + 1, child)
    if (childShape === metric && !child.name) throw new InvalidProtobufError()
    into[key] ??= []
    const list = into[key] as Message[]
    list.push(child)
    return
  }

  // A repeated occurrence of a singular embedded message merges into the first.
  const previous = into[key] as Message | undefined
  const child = previous ?? {}
  into[key] = child
  project(r, childEnd, childShape, depth + 1, child, Boolean(previous))
}

function project(
  r: ProtobufReader,
  end: number,
  shape: Shape,
  depth: number,
  into?: Message,
  merge = false,
): void {
  if (depth > MAX_PROTOBUF_DEPTH) throw new InvalidProtobufError()
  let selected = merge && into ? previousChoice(shape, into) : undefined
  while (r.offset < end) {
    const tag = r.tag(end)
    const field = shape[tag >>> 3]
    if (!field) {
      r.skip(tag, end, depth)
      continue
    }
    if (into && field.choice && selected !== field.key) {
      if (selected !== undefined) delete into[selected]
      selected = field.key
    }
    readField(r, end, tag, field, depth, into)
  }
}

function decode(bytes: Uint8Array | null, shape: Shape): unknown {
  const out: Message = {}
  if (bytes !== null && bytes.byteLength > 0) {
    const reader = new ProtobufReader(bytes)
    project(reader, reader.length, shape, 0, out)
  }
  return out
}

/** Read the bounded wire envelope before invoking the JSON path's row normalizer. */
export function parseProtobufLogsRequest(
  bytes: Uint8Array | null,
  options: ParseOtlpOptions,
): ParsedOtlpLogs {
  return normalizeOtlpLogs(decode(bytes, logs) as OtlpLogsRequest, options)
}

export function parseProtobufMetricsRequest(
  bytes: Uint8Array | null,
  options: ParseOtlpOptions,
  keep?: (row: NewOtelMetricRow) => boolean,
): ParsedOtlpMetrics {
  return normalizeOtlpMetrics(decode(bytes, metrics) as OtlpMetricsRequest, options, keep)
}

export function parseProtobufTracesRequest(
  bytes: Uint8Array | null,
  options: ParseOtlpTracesOptions,
): ParsedOtlpTraces {
  return normalizeOtlpTraces(decode(bytes, traces) as OtlpTracesRequest, options)
}
