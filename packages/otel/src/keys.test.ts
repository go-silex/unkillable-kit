import { describe, expect, it } from 'vitest'
import {
  generateOtelIngestKey,
  hashOtelIngestKey,
  hasOtelIngestKeyFormat,
  OTEL_INGEST_KEY_PREFIX,
  otelIngestKeyPrefix,
  parseOtelBearer,
  verifyOtelIngestKey,
} from './keys'

describe('OTLP ingest keys', () => {
  it('generates well-formed otlp_ keys with 12-char indexed prefix and constant-time hash verify', async () => {
    const key = generateOtelIngestKey()
    expect(key.startsWith(OTEL_INGEST_KEY_PREFIX)).toBe(true)
    expect(key).toHaveLength(53)
    expect(hasOtelIngestKeyFormat(key)).toBe(true)
    expect(otelIngestKeyPrefix(key)).toBe(key.slice(0, 12))

    const digest = await hashOtelIngestKey(key)
    expect(digest).toMatch(/^[0-9a-f]{64}$/)
    expect(await verifyOtelIngestKey(key, digest)).toBe(true)

    const other = generateOtelIngestKey()
    expect(await verifyOtelIngestKey(other, digest)).toBe(false)
  })

  it('rejects @kit/auth sk_ keys and malformed tokens', async () => {
    const skKey = `sk_${'a'.repeat(48)}`
    expect(hasOtelIngestKeyFormat(skKey)).toBe(false)
    expect(parseOtelBearer(`Bearer ${skKey}`)).toBeNull()
    expect(() => otelIngestKeyPrefix(skKey)).toThrow(/Invalid OTLP ingest key/)

    const valid = generateOtelIngestKey()
    const digest = await hashOtelIngestKey(valid)
    expect(await verifyOtelIngestKey(skKey, digest)).toBe(false)
    expect(parseOtelBearer(undefined)).toBeNull()
    expect(parseOtelBearer('')).toBeNull()
    expect(parseOtelBearer('Basic abc')).toBeNull()
    expect(parseOtelBearer(`Bearer ${valid}`)).toBe(valid)
    expect(parseOtelBearer(`bearer   ${valid}  `)).toBe(valid)
  })
})
