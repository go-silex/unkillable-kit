import * as z from 'zod'
import type { InferFailureCode, InferFinish, InferResult } from './codes'

const MAX_BODY_BYTES = 65_536

const answerSchema = z.object({
  choices: z
    .array(
      z.object({
        message: z.object({ content: z.string() }),
        // Read, never validated: a bad reason drops the signal, not the answer.
        finish_reason: z.unknown().optional(),
      }),
    )
    .min(1),
  usage: z.object({ total_tokens: z.number().int().nonnegative() }),
})

async function readBounded(response: Response): Promise<string | null> {
  const declared = response.headers.get('content-length')
  if (declared !== null && /^[0-9]+$/.test(declared) && Number(declared) > MAX_BODY_BYTES) {
    await response.body?.cancel()
    return null
  }
  const reader = response.body?.getReader()
  if (!reader) return ''
  const chunks: Uint8Array[] = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (!value) continue
    total += value.byteLength
    if (total > MAX_BODY_BYTES) {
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
  return new TextDecoder().decode(bytes)
}

/** Status and the step header only. A failed parse is not stringified. */
export async function classify(response: Response): Promise<InferResult | InferFailureCode> {
  if (response.status === 429) {
    await response.body?.cancel()
    return 'BUDGET_REFUSED'
  }
  if (response.status === 408 || response.status === 504) {
    await response.body?.cancel()
    return 'TIMEOUT'
  }
  if (response.status !== 200) {
    await response.body?.cancel()
    return 'GATEWAY_EXHAUSTED'
  }
  const raw = await readBounded(response)
  if (raw === null) return 'MALFORMED_ANSWER'
  let body: unknown
  try {
    body = JSON.parse(raw)
  } catch {
    return 'MALFORMED_ANSWER'
  }
  const parsed = answerSchema.safeParse(body)
  if (!parsed.success) return 'MALFORMED_ANSWER'
  const step = response.headers.get('cf-aig-step')
  const fallback = step !== null && /^[0-9]+$/.test(step) && Number(step) > 0
  const first = parsed.data.choices[0]
  // Only the two known literals of the text's own choice; never derived from anything else.
  const reason = first.finish_reason
  const finish: InferFinish | undefined =
    reason === 'stop' || reason === 'length' ? reason : undefined
  return {
    text: first.message.content,
    tokens: parsed.data.usage.total_tokens,
    fallback,
    ...(finish === undefined ? {} : { finish }),
  }
}
