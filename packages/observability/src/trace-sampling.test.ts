import { describe, expect, it } from 'vitest'
import { newTraceId } from './trace-context'
import { keyedSampler } from './trace-sampling'

const ids = Array.from({ length: 400 }, newTraceId)

async function sampledShare(secret: string, ratio: number, traceIds = ids): Promise<number> {
  const sample = keyedSampler(secret, ratio)
  const decisions = await Promise.all(traceIds.map((id) => sample(id)))
  return decisions.filter(Boolean).length / traceIds.length
}

describe('keyedSampler', () => {
  it('never samples at 0 and always at 1', async () => {
    expect(await sampledShare('fixture-secret', 0)).toBe(0)
    expect(await sampledShare('fixture-secret', 1)).toBe(1)
  })

  it('decides one trace alike every time for one secret', async () => {
    const first = keyedSampler('fixture-secret', 0.5)
    const second = keyedSampler('fixture-secret', 0.5)
    for (const id of ids.slice(0, 50)) expect(await first(id)).toBe(await second(id))
  })

  it('keeps the configured share even for ids chosen by their low bits', async () => {
    const chosen = Array.from(
      { length: 400 },
      (_, i) => `${(i + 1).toString(16).padStart(24, '0')}00000000`,
    )
    const share = await sampledShare('fixture-secret', 0.25, chosen)
    expect(share).toBeGreaterThan(0.15)
    expect(share).toBeLessThan(0.35)
  })

  it('depends on the secret', async () => {
    const a = keyedSampler('fixture-secret-a', 0.5)
    const b = keyedSampler('fixture-secret-b', 0.5)
    const differing = await Promise.all(ids.map(async (id) => (await a(id)) !== (await b(id))))
    expect(differing.some(Boolean)).toBe(true)
  })
})
