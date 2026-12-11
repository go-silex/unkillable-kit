const GRPC_INVALID_ARGUMENT = 3
const GRPC_RESOURCE_EXHAUSTED = 8
/** OTLP JSON envelopes nest about 10 levels plus 4 per AnyValue level; deeper input is hostile. */
const MAX_JSON_DEPTH = 64
const TOO_LARGE_MESSAGE = 'Request body exceeds maximum allowed bytes'

const QUOTE = 0x22
const BACKSLASH = 0x5c
const OPEN_BRACE = 0x7b
const CLOSE_BRACE = 0x7d
const OPEN_BRACKET = 0x5b
const CLOSE_BRACKET = 0x5d

/** A request-body rejection carrying its HTTP status and OTLP (gRPC) status code. */
export class RequestBodyError extends Error {
  constructor(
    readonly status: 400 | 413 | 415,
    readonly grpcCode: number,
    message: string,
  ) {
    super(message)
  }
}

function badRequest(message: string): RequestBodyError {
  return new RequestBodyError(400, GRPC_INVALID_ARGUMENT, message)
}

function tooLarge(): RequestBodyError {
  return new RequestBodyError(413, GRPC_RESOURCE_EXHAUSTED, TOO_LARGE_MESSAGE)
}

/** Pass received bytes through, failing the stream once more than `maxBytes` arrive. */
function receivedByteCap(
  maxBytes: number,
): TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>> {
  let total = 0
  return new TransformStream({
    transform(chunk, controller) {
      total += chunk.byteLength
      if (total > maxBytes) throw tooLarge()
      controller.enqueue(chunk)
    },
  })
}

async function readBounded(stream: ReadableStream<Uint8Array>, maxBytes: number) {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel()
        throw tooLarge()
      }
      chunks.push(value)
    }
  } catch (err) {
    if (err instanceof RequestBodyError) throw err
    throw badRequest('Unreadable request body')
  } finally {
    reader.releaseLock()
  }
  const combined = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    combined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return combined
}

/** Index of the quote closing the string literal that opens at `start` (or the text length). */
function stringEnd(text: string, start: number): number {
  for (let i = start + 1; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code === QUOTE) return i
    if (code === BACKSLASH) i += 1
  }
  return text.length
}

/** Linear scan for structural nesting, so recursive parsing never sees hostile depth. */
function exceedsJsonDepth(text: string, maxDepth: number): boolean {
  let depth = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code === QUOTE) {
      i = stringEnd(text, i)
    } else if (code === OPEN_BRACE || code === OPEN_BRACKET) {
      depth += 1
      if (depth > maxDepth) return true
    } else if (code === CLOSE_BRACE || code === CLOSE_BRACKET) {
      depth -= 1
    }
  }
  return false
}

/**
 * Read an `identity` or `gzip` body. The declared length, received bytes and decompressed bytes
 * are each capped at `maxBytes`. An absent identity body is an empty byte sequence.
 */
export async function readBoundedBody(
  request: Request,
  maxBytes: number,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const declared = Number(request.headers.get('content-length') ?? Number.NaN)
  if (declared > maxBytes) throw tooLarge()
  const encoding = (request.headers.get('content-encoding') ?? 'identity').trim().toLowerCase()
  if (encoding !== 'identity' && encoding !== 'gzip') {
    throw new RequestBodyError(
      415,
      GRPC_INVALID_ARGUMENT,
      'Content-Encoding must be gzip or identity',
    )
  }
  if (!request.body) {
    if (encoding === 'gzip') throw badRequest('Empty request body')
    return null
  }

  const stream =
    encoding === 'gzip'
      ? request.body
          .pipeThrough(receivedByteCap(maxBytes))
          .pipeThrough(new DecompressionStream('gzip'))
      : request.body
  return readBounded(stream, maxBytes)
}

export async function readBoundedJson(request: Request, maxBytes: number): Promise<unknown> {
  const bytes = await readBoundedBody(request, maxBytes)
  if (bytes === null) throw badRequest('Empty request body')
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes)
  } catch {
    throw badRequest('Request body is not valid UTF-8')
  }
  if (exceedsJsonDepth(text, MAX_JSON_DEPTH)) throw badRequest('JSON nesting too deep')
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw badRequest('Invalid JSON request body')
  }
}
