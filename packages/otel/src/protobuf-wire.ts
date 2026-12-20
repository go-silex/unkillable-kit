export const WireType = {
  Varint: 0,
  Fixed64: 1,
  LengthDelimited: 2,
  StartGroup: 3,
  EndGroup: 4,
  Fixed32: 5,
} as const

export type WireType = (typeof WireType)[keyof typeof WireType]

export const MAX_PROTOBUF_DEPTH = 64

export class InvalidProtobufError extends Error {
  constructor() {
    super('Invalid protobuf message')
    this.name = 'InvalidProtobufError'
  }
}

// ignoreBOM preserves a leading U+FEFF as part of the field value.
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export class ProtobufReader {
  private pos = 0
  private readonly view: DataView

  constructor(private readonly input: Uint8Array) {
    this.view = new DataView(input.buffer, input.byteOffset, input.byteLength)
  }

  get offset(): number {
    return this.pos
  }
  get length(): number {
    return this.input.length
  }

  private require(end: number, size: number): void {
    if (!Number.isInteger(end) || end > this.length || end < this.pos || size > end - this.pos) {
      throw new InvalidProtobufError()
    }
  }

  // Tags and lengths are uint32, unlike signed int32 values encoded as 64-bit varints.
  uint32(end: number): number {
    let value = 0
    for (let i = 0; i < 5; i++) {
      this.require(end, 1)
      const byte = this.input[this.pos++]
      if (i === 4 && byte > 15) throw new InvalidProtobufError()
      value += (byte & 0x7f) * 2 ** (7 * i)
      if (byte < 0x80) return value
    }
    throw new InvalidProtobufError()
  }

  tag(end: number): number {
    const tag = this.uint32(end)
    if (tag < 8 || (tag & 7) > WireType.Fixed32) throw new InvalidProtobufError()
    return tag
  }

  bytesEnd(end: number): number {
    const size = this.uint32(end)
    this.require(end, size)
    return this.pos + size
  }

  bytes(end: number): Uint8Array {
    const limit = this.bytesEnd(end)
    const value = this.input.subarray(this.pos, limit)
    this.pos = limit
    return value
  }

  string(end: number): string {
    const value = this.bytes(end)
    try {
      return utf8.decode(value)
    } catch {
      throw new InvalidProtobufError()
    }
  }

  varint(end: number): bigint {
    let value = 0n
    for (let i = 0; i < 10; i++) {
      this.require(end, 1)
      const byte = this.input[this.pos++]
      if (i === 9 && byte > 1) throw new InvalidProtobufError()
      value |= BigInt(byte & 0x7f) << BigInt(7 * i)
      if (byte < 0x80) return value
    }
    throw new InvalidProtobufError()
  }

  skipVarint(end: number): void {
    for (let i = 0; i < 10; i++) {
      this.require(end, 1)
      const byte = this.input[this.pos++]
      if (i === 9 && byte > 1) throw new InvalidProtobufError()
      if (byte < 0x80) return
    }
    throw new InvalidProtobufError()
  }

  double(end: number): number {
    this.require(end, 8)
    const value = this.view.getFloat64(this.pos, true)
    this.pos += 8
    return value
  }

  fixed64(end: number, signed = false): bigint {
    this.require(end, 8)
    const value = signed
      ? this.view.getBigInt64(this.pos, true)
      : this.view.getBigUint64(this.pos, true)
    this.pos += 8
    return value
  }

  skip(tag: number, end: number, depth: number): void {
    switch (tag & 7) {
      case WireType.Varint:
        this.skipVarint(end)
        return
      case WireType.Fixed64:
        this.require(end, 8)
        this.pos += 8
        return
      case WireType.LengthDelimited:
        this.pos = this.bytesEnd(end)
        return
      case WireType.StartGroup: {
        if (depth >= MAX_PROTOBUF_DEPTH) throw new InvalidProtobufError()
        const field = tag >>> 3
        while (this.pos < end) {
          const nested = this.tag(end)
          if ((nested & 7) === WireType.EndGroup) {
            if (nested >>> 3 !== field) throw new InvalidProtobufError()
            return
          }
          this.skip(nested, end, depth + 1)
        }
        throw new InvalidProtobufError()
      }
      case WireType.Fixed32:
        this.require(end, 4)
        this.pos += 4
        return
      default:
        // EndGroup is valid only when consumed by its matching StartGroup.
        throw new InvalidProtobufError()
    }
  }
}
