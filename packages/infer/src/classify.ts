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

/** Our cancel is cleanup. Its rejection must not replace the code already chosen. */
async function discard(stream: { cancel(): Promise<void> } | null | undefined): Promise<void> {
  if (!stream) return
  await stream.cancel().catch(() => undefined)
}

async function readBounded(response: Response): Promise<string | null> {
  const declared = response.headers.get('content-length')
  if (declared !== null && /^[0-9]+$/.test(declared) && Number(declared) > MAX_BODY_BYTES) {
    await discard(response.body)
    return null
  }
  const reader = response.body?.getReader()
  if (!reader) return ''
  const decoder = new TextDecoder()
  let text = ''
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > MAX_BODY_BYTES) {
        await discard(reader)
        return null
      }
      text += decoder.decode(value, { stream: true })
    }
  } catch {
    // The gateway already answered. A failed read is incomplete, not a pre-answer failure.
    await discard(reader)
    return null
  }
  return text + decoder.decode()
}

/** Status and the step header only. A failed parse is not stringified. */
export async function classify(response: Response): Promise<InferResult | InferFailureCode> {
  if (response.status === 429) {
    await discard(response.body)
    return 'BUDGET_REFUSED'
  }
  if (response.status === 408 || response.status === 504) {
    await discard(response.body)
    return 'TIMEOUT'
  }
  if (response.status !== 200) {
    await discard(response.body)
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
