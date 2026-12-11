import { describe, expect, it } from 'vitest'
import {
  cleanBoundedString,
  decodeOtlpAttributes,
  isSensitiveAttributeKey,
  sanitizeAttributes,
  serializeBoundedAttributes,
  unwrapOtlpAnyValue,
} from './sanitize'

describe('OTLP attribute decoding and sanitization', () => {
  it('decodes all OTLP AnyValue variants with bounded depth and arrays', () => {
    const attrs = decodeOtlpAttributes([
      { key: 'str', value: { stringValue: 'hello\0world' } },
      { key: 'flag', value: { boolValue: true } },
      { key: 'count', value: { intValue: '42' } },
      { key: 'num', value: { intValue: 7 } },
      { key: 'big', value: { intValue: 'not-a-number' } },
      { key: 'dbl', value: { doubleValue: 1.25 } },
      { key: 'bytes', value: { bytesValue: 'AQID' } },
      { key: 'arr', value: { arrayValue: { values: [{ stringValue: 'a' }, { intValue: 2 }] } } },
      {
        key: 'nested',
        value: {
          kvlistValue: { values: [{ key: 'skill_name', value: { stringValue: 'brief' } }] },
        },
      },
      { key: 'empty', value: {} },
    ])

    expect(attrs).toEqual({
      str: 'helloworld',
      flag: true,
      count: 42,
      num: 7,
      big: 'not-a-number',
      dbl: 1.25,
      bytes: 'AQID',
      arr: ['a', 2],
      nested: { skill_name: 'brief' },
      empty: null,
    })

    // Depth overflow returns null cleanly
    expect(unwrapOtlpAnyValue({ stringValue: 'x' }, 100, 10)).toBeNull()
    expect(decodeOtlpAttributes(null)).toEqual({})
  })

  it('strips prompt/response bodies by default while preserving prompt.id and token counters', () => {
    expect(isSensitiveAttributeKey('prompt.id', false)).toBe(false)
    expect(isSensitiveAttributeKey('input_tokens', false)).toBe(false)
    expect(isSensitiveAttributeKey('output_tokens', false)).toBe(false)
    expect(isSensitiveAttributeKey('cache_read_tokens', false)).toBe(false)

    expect(isSensitiveAttributeKey('prompt', false)).toBe(true)
    expect(isSensitiveAttributeKey('prompt_text', false)).toBe(true)
    expect(isSensitiveAttributeKey('assistant_response', false)).toBe(true)
    expect(isSensitiveAttributeKey('raw_api_body', false)).toBe(true)
    expect(isSensitiveAttributeKey('authorization', false)).toBe(true)
    expect(isSensitiveAttributeKey('authorization', true)).toBe(true)
    expect(isSensitiveAttributeKey('api_key', true)).toBe(true)
    expect(isSensitiveAttributeKey('prompt', true)).toBe(false)
    expect(isSensitiveAttributeKey('   ', true)).toBe(true)

    const raw = {
      'prompt.id': 'p-1',
      input_tokens: 1200,
      prompt: 'secret client strategy',
      assistant_response: 'full model reply',
      authorization: 'Bearer leak',
      nested: {
        skill_name: 'brief',
        user_prompt: 'nested prompt',
        access_token: 'secret',
      },
      badNum: Number.NaN,
    }

    const masked = sanitizeAttributes(raw, { captureContent: false, maxStringChars: 50 })
    expect(masked).toEqual({
      'prompt.id': 'p-1',
      input_tokens: 1200,
      nested: { skill_name: 'brief' },
      badNum: null,
    })

    const optedIn = sanitizeAttributes(raw, { captureContent: true, maxStringChars: 50 })
    expect(optedIn.prompt).toBe('secret client strategy')
    expect(optedIn.assistant_response).toBe('full model reply')
    expect(optedIn.authorization).toBeUndefined()
    expect((optedIn.nested as Record<string, unknown>).access_token).toBeUndefined()
  })

  it('bounds string length and serialized JSON byte length cleanly', () => {
    expect(cleanBoundedString('abcdef', 3)).toBe('abc')

    const large = {
      small: 'ok',
      hugeA: 'x'.repeat(2000),
      hugeB: 'y'.repeat(2000),
    }
    const serialized = serializeBoundedAttributes(large, 128)
    expect(serialized.length).toBeLessThanOrEqual(128)
    const parsed = JSON.parse(serialized) as Record<string, unknown>
    expect(parsed.small).toBe('ok')
    expect(parsed._truncated).toBe(true)

    // Tiny cap falls back cleanly to valid empty JSON object
    expect(serializeBoundedAttributes({ a: '1234567890' }, 5)).toBe('{}')
  })
})
