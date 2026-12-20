const utf8 = new TextEncoder()
const EMPTY_EXPORT_RESPONSE = new Uint8Array(0)

function appendVarint(bytes: number[], value: number): void {
  let rest = value
  while (rest >= 128) {
    bytes.push((rest % 128) + 128)
    rest = Math.floor(rest / 128)
  }
  bytes.push(rest)
}

/** Status and both export PartialSuccess messages use tag 1 for the number, 2 for the text. */
function encodeCodeAndMessage(code: number, message: string, partial: boolean) {
  const text = utf8.encode(message)
  const fields = [0x08]
  appendVarint(fields, code)
  fields.push(0x12)
  appendVarint(fields, text.byteLength)

  const header: number[] = []
  if (partial) {
    header.push(0x0a)
    appendVarint(header, fields.length + text.byteLength)
  }
  const bytes = new Uint8Array(header.length + fields.length + text.byteLength)
  bytes.set(header)
  bytes.set(fields, header.length)
  bytes.set(text, header.length + fields.length)
  return bytes
}

/** Serialized google.rpc.Status (non-OK). */
export function encodeProtobufStatus(code: number, message: string): Uint8Array<ArrayBuffer> {
  return encodeCodeAndMessage(code, message, false)
}

/** Both OTLP Export*ServiceResponse messages have the same partial_success wire shape. */
export function encodeProtobufExportResponse(partial?: {
  rejected: number
  message: string
}): Uint8Array<ArrayBuffer> {
  return partial
    ? encodeCodeAndMessage(partial.rejected, partial.message, true)
    : EMPTY_EXPORT_RESPONSE
}
