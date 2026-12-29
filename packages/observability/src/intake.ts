import * as z from 'zod'
import {
  BROWSER_INTAKE_MAX_BYTES,
  BROWSER_INTAKE_MAX_REPORTS,
  type BrowserReport,
  ERROR_TYPES,
  isLocationId,
} from './index'

/** Why a relay request body was refused before any quota or export decision. */
export type IntakeFailure = 'unsupported_media_type' | 'too_large' | 'invalid'

export type IntakeResult =
  { outcome: 'parsed'; reports: BrowserReport[] } | { outcome: IntakeFailure }

/** Strict projection: exactly `{ reports: [{ errorType, location? }] }`, nothing else. */
const intakeSchema = z.strictObject({
  reports: z
    .array(
      z.strictObject({
        errorType: z.enum(ERROR_TYPES),
        location: z.string().refine(isLocationId).optional(),
      }),
    )
    .min(1)
    .max(BROWSER_INTAKE_MAX_REPORTS),
})

/** UTF-8 body of a request or response, or null past `maxBytes`. Throws on invalid UTF-8. */
export async function readBoundedText(
  message: Request | Response,
  maxBytes: number,
): Promise<string | null> {
  if (Number(message.headers.get('content-length')) > maxBytes) return null
  if (!message.body) return ''
  const reader = message.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel()
      return null
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes)
}

/** Read one relay request under the byte cap and project it onto the wire contract. */
export async function parseBrowserIntake(request: Request): Promise<IntakeResult> {
  const contentType = request.headers.get('content-type') ?? ''
  if (!/^application\/json\s*(?:;|$)/i.test(contentType)) {
    return { outcome: 'unsupported_media_type' }
  }
  try {
    const text = await readBoundedText(request, BROWSER_INTAKE_MAX_BYTES)
    if (text === null) return { outcome: 'too_large' }
    const result = intakeSchema.safeParse(JSON.parse(text))
    return result.success
      ? { outcome: 'parsed', reports: result.data.reports }
      : { outcome: 'invalid' }
  } catch {
    return { outcome: 'invalid' }
  }
}
