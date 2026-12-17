import * as z from 'zod'
import { readBoundedText } from './intake'

const EXPORT_RESPONSE_MAX_BYTES = 16_384

const count = z
  .union([z.number().int().nonnegative(), z.string().regex(/^\d+$/).transform(Number)])
  .optional()

/**
 * OTLP/HTTP JSON `ExportLogsServiceResponse` and `ExportTraceServiceResponse`. Unknown fields are
 * tolerated for forward compatibility; int64 counts may be numbers or decimal strings, and an
 * omitted count is 0.
 */
const exportResponseSchema = z.object({
  partialSuccess: z
    .object({
      rejectedLogRecords: count,
      rejectedSpans: count,
      errorMessage: z.string().optional(),
    })
    .nullish(),
})

/**
 * Classify one OTLP export response. Delivered (`null`) only on a confirmed acknowledgment: a 2xx
 * whose body is empty, or is read in full under the cap and matches the OTLP response schema
 * with no rejected record. Anything else is a drop: stalled, truncated, unreadable or
 * malformed bodies included.
 */
export async function acknowledgment(
  response: Response,
  rejected: 'rejectedLogRecords' | 'rejectedSpans' = 'rejectedLogRecords',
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
  let parsed: ReturnType<typeof exportResponseSchema.safeParse>
  try {
    parsed = exportResponseSchema.safeParse(JSON.parse(text))
  } catch {
    return 'export_failed'
  }
  if (!parsed.success) return 'export_failed'
  return (parsed.data.partialSuccess?.[rejected] ?? 0) > 0 ? 'export_rejected' : null
}
