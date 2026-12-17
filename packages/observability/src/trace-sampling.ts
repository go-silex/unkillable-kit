/**
 * Server-side ratio sampling keyed by a server secret. The decision is a deterministic function
 * of the trace id, so the API and the browser span relay agree on one trace without shared
 * state, but a caller cannot pick a trace id that forces or suppresses recording without the
 * secret.
 */

const encoder = new TextEncoder()

export type Sampler = (traceId: string) => Promise<boolean>

export function keyedSampler(secret: string, ratio: number): Sampler {
  if (ratio <= 0) return async () => false
  if (ratio >= 1) return async () => true
  const threshold = Math.floor(ratio * 0x1_0000_0000)
  let key: Promise<CryptoKey> | undefined
  return async (traceId) => {
    key ??= crypto.subtle.importKey(
      'raw',
      encoder.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    )
    const mac = await crypto.subtle.sign(
      'HMAC',
      await key,
      encoder.encode(`kit.trace.sample:${traceId}`),
    )
    return new DataView(mac).getUint32(0) < threshold
  }
}
