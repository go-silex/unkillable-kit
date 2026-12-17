import { readBoundedText } from './intake'

const EXPORT_RESPONSE_MAX_BYTES = 16_384

/**
 * Classify one OTLP export response. Delivered (`null`) only on a confirmed acknowledgment: a 2xx
 * whose body is empty, or is read in full under the cap as a JSON object reporting no rejected
 * record. Anything else is a drop: a stalled, truncated or unreadable body included.
 */
export async function acknowledgment(
  response: Response,
): Promise<'export_failed' | 'export_rejected' | null> {
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined)
    return 'export_failed'
  }
  let text: string | null
  try {
    text = await readBoundedText(response, EXPORT_RESPONSE_MAX_BYTES)
  } catch {
    return 'export_failed'
  }
  if (text === null) return 'export_failed'
  if (text.trim() === '') return null
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    return 'export_failed'
  }
  if (body === null || typeof body !== 'object') return 'export_failed'
  const partial = (body as { partialSuccess?: unknown }).partialSuccess
  if (partial === undefined || partial === null) return null
  if (typeof partial !== 'object') return 'export_failed'
  const rejected = Number((partial as { rejectedLogRecords?: unknown }).rejectedLogRecords ?? 0)
  if (!Number.isFinite(rejected)) return 'export_failed'
  return rejected > 0 ? 'export_rejected' : null
}
