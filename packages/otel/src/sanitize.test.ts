import { describe, expect, it } from 'vitest'
import {
  composeAttributesJson,
  serializeBoundedAttributes,
  toAttributeFragments,
} from './attributes-json'
import { parseProtobufLogsRequest } from './otlp-protobuf'
import { otlpProtobufBytes } from './otlp-protobuf.fixture'
import {
  cleanBoundedString,
  decodeOtlpAttributes,
  isSensitiveAttributeKey,
  redactSensitiveText,
  sanitizeAttributes,
  unwrapOtlpAnyValue,
} from './sanitize'

describe('OTLP attribute decoding', () => {
  it('decodes AnyValue variants, keeps int64 exact and decodes JSON-encoded strings', () => {
    const attrs = decodeOtlpAttributes([
      { key: 'str', value: { stringValue: 'hello\0world' } },
      { key: 'flag', value: { boolValue: true } },
      { key: 'count', value: { intValue: '42' } },
      { key: 'num', value: { intValue: 7 } },
      { key: 'unsafe', value: { intValue: '9007199254740993' } },
      { key: 'notInt', value: { intValue: 'not-a-number' } },
      { key: 'emptyInt', value: { intValue: '' } },
      { key: 'dbl', value: { doubleValue: 1.25 } },
      { key: 'bytes', value: { bytesValue: 'AQID' } },
      { key: 'arr', value: { arrayValue: { values: [{ stringValue: 'a' }, { intValue: 2 }] } } },
      {
        key: 'nested',
        value: { kvlistValue: { values: [{ key: 'skill_name', value: { stringValue: 'b' } }] } },
      },
      { key: 'json', value: { stringValue: '{"skill_name":"brief","n":[1,2]}' } },
      { key: 'notJson', value: { stringValue: '[INFO] started' } },
      { key: 'empty', value: {} },
    ])

    expect(attrs).toEqual({
      str: 'helloworld',
      flag: true,
      count: 42,
      num: 7,
      unsafe: '9007199254740993',
      notInt: 'not-a-number',
      emptyInt: null,
      dbl: 1.25,
      bytes: 'AQID',
      arr: ['a', 2],
      nested: { skill_name: 'b' },
      json: { skill_name: 'brief', n: [1, 2] },
      notJson: '[INFO] started',
      empty: null,
    })
    expect(unwrapOtlpAnyValue({ stringValue: 'x' }, 100, 10)).toBeNull()
    expect(decodeOtlpAttributes(null)).toEqual({})
  })

  it('keeps at most 128 keys per attribute level', () => {
    const many = Array.from({ length: 200 }, (_, i) => ({ key: `k${i}`, value: { intValue: i } }))
    expect(Object.keys(decodeOtlpAttributes(many))).toHaveLength(128)
  })
})

describe('OTLP attribute privacy', () => {
  it('classifies content and credential keys by their canonical form', () => {
    for (const key of ['prompt.id', 'input_tokens', 'token_type', 'token_count', 'tokens']) {
      expect(isSensitiveAttributeKey(key, false)).toBe(false)
    }
    for (const key of ['prompt', 'raw_api_body', 'tool_parameters', 'tool_input', 'bash_command']) {
      expect(isSensitiveAttributeKey(key, false)).toBe(true)
      expect(isSensitiveAttributeKey(key, true)).toBe(false)
    }
    for (const key of [
      'authorization',
      ' Authorization ',
      'x-api-key',
      'accessToken',
      'csrf_token',
      'session.token',
      'credentials',
      'api\0_key',
      'pass\nword',
      '   ',
      'k'.repeat(257),
    ]) {
      expect(isSensitiveAttributeKey(key, true)).toBe(true)
    }
  })

  it('strips content by default, credentials always, and stores canonical keys', () => {
    const raw = {
      'prompt.id': 'p-1',
      input_tokens: 1200,
      prompt: 'secret client strategy',
      ' team ': 'ops',
      'api\0_key': 'leak',
      authorization: 'Bearer leak',
      nested: { skill_name: 'brief', user_prompt: 'nested prompt', access_token: 'secret' },
      list: [{ prompt: 'drop', ok: 'keep' }],
      badNum: Number.NaN,
    }

    expect(sanitizeAttributes(raw, { captureContent: false, maxStringChars: 50 })).toEqual({
      'prompt.id': 'p-1',
      input_tokens: 1200,
      team: 'ops',
      nested: { skill_name: 'brief' },
      list: [{ ok: 'keep' }],
      badNum: null,
    })
    const optedIn = sanitizeAttributes(raw, { captureContent: true, maxStringChars: 50 })
    expect(optedIn.prompt).toBe('secret client strategy')
    expect(optedIn).not.toHaveProperty('authorization')
    expect(optedIn.nested).toEqual({ skill_name: 'brief', user_prompt: 'nested prompt' })
  })

  it('filters credentials inside JSON-encoded tool parameters when content is captured', () => {
    const decoded = decodeOtlpAttributes([
      {
        key: 'tool_parameters',
        value: {
          stringValue: JSON.stringify({
            skill_name: 'deploy',
            headers: { Authorization: 'Bearer abcdefghijkl' },
            api_key: 'k',
          }),
        },
      },
    ])
    expect(sanitizeAttributes(decoded, { captureContent: true })).toEqual({
      tool_parameters: { skill_name: 'deploy', headers: {} },
    })
    expect(sanitizeAttributes(decoded, { captureContent: false })).toEqual({})

    // JSON too large to decode cannot be filtered key by key, so it is not stored at all.
    const oversized = JSON.stringify({ token: 'opaque-secret', pad: 'x'.repeat(70_000) })
    const huge = decodeOtlpAttributes([
      { key: 'tool_parameters', value: { stringValue: oversized } },
    ])
    expect(sanitizeAttributes(huge, { captureContent: true })).toEqual({ tool_parameters: null })
    expect(
      decodeOtlpAttributes([
        { key: 'n', value: { intValue: 2 ** 53 + 2 } },
        { key: 'm', value: { intValue: 7 } },
      ]),
    ).toEqual({ n: null, m: 7 })
  })

  it('applies content opt-in and unconditional credential filtering to protobuf AnyValues', () => {
    const options = { orgId: 'org-a', receivedAt: 0 }
    const bytes = otlpProtobufBytes('logs')
    const [masked] = parseProtobufLogsRequest(bytes, { ...options, captureContent: false }).events
    const [captured] = parseProtobufLogsRequest(bytes, { ...options, captureContent: true }).events
    expect(masked?.bodyText).toBeNull()
    expect(captured?.bodyText).toBe('private prompt body')
    const maskedAttributes = JSON.parse(masked?.attributesJson ?? '{}') as Record<string, unknown>
    const capturedAttributes = JSON.parse(captured?.attributesJson ?? '{}') as Record<
      string,
      unknown
    >
    expect(maskedAttributes).not.toHaveProperty('prompt')
    expect(maskedAttributes).not.toHaveProperty('tool_parameters')
    expect(capturedAttributes).toMatchObject({
      prompt: 'private prompt',
      tool_parameters: { command: 'echo synthetic' },
    })
    for (const attrs of [maskedAttributes, capturedAttributes]) {
      expect(attrs.error).toBe('[redacted]')
    }
    // Unrecognized text is stored only with capture on.
    expect(maskedAttributes.context).toEqual({ labels: [true, -7, 1.25] })
    expect(capturedAttributes.context).toEqual({
      region: 'local',
      labels: ['sample', true, -7, 'AQID', 1.25],
    })
    expect(capturedAttributes).not.toHaveProperty('tool_parameters.api_key')
  })

  it('redacts credential assignments and known token shapes inside values', () => {
    expect(redactSensitiveText('call failed: 401 for Bearer abcdefgh12345678')).toBe(
      'call failed: 401 for [redacted]',
    )
    expect(redactSensitiveText(`key sk-ant-${'a'.repeat(24)} rejected`)).toBe(
      'key [redacted] rejected',
    )
    expect(redactSensitiveText(`otlp_${'0'.repeat(48)}`)).toBe('[redacted]')
    expect(redactSensitiveText('{"api_key": "truncated…')).toBe('[redacted]')
    expect(redactSensitiveText('PASSWORD=hunter2')).toBe('[redacted]')
    expect(redactSensitiveText('{"token": "opaque" (truncated')).toBe('[redacted]')
    expect(redactSensitiveText('x-auth-token=abc')).toBe('[redacted]')
    expect(redactSensitiveText('input_tokens: 5')).toBe('input_tokens: 5')
    expect(redactSensitiveText('plain message')).toBe('plain message')
    expect(
      sanitizeAttributes({ cmd: 'curl -H "x-api-key: abc"' }, { captureContent: true }),
    ).toEqual({ cmd: '[redacted]' })
  })
})

describe('bounded attributes JSON', () => {
  it('drops the largest members first, marks truncation and never exceeds the byte cap', () => {
    expect(cleanBoundedString('abcdef', 3)).toBe('abc')
    const serialized = serializeBoundedAttributes(
      { small: 'ok', hugeA: 'x'.repeat(2000), hugeB: 'é'.repeat(2000) },
      128,
    )
    expect(new TextEncoder().encode(serialized).byteLength).toBeLessThanOrEqual(128)
    expect(JSON.parse(serialized)).toEqual({ small: 'ok', _truncated: true })
    expect(serializeBoundedAttributes({ a: '1234567890' }, 5)).toBe('{}')
    expect(serializeBoundedAttributes({ a: 1, _truncated: 'x', b: 'y'.repeat(50) }, 40)).toBe(
      '{"a":1,"_truncated":true}',
    )
  })

  it('counts multi-byte UTF-8 exactly and lets record attributes override resource ones', () => {
    const resource = toAttributeFragments({ team: 'ops', host: 'h'.repeat(100), emoji: '🙂' }, 40)
    expect(resource.map((f) => f.key).sort()).toEqual(['emoji', 'team'])
    expect(resource.find((f) => f.key === 'emoji')?.bytes).toBe(14)
    const merged = composeAttributesJson([resource, toAttributeFragments({ team: 'dev' })], 1024)
    expect(JSON.parse(merged)).toEqual({ team: 'dev', emoji: '🙂' })
  })

  it('keeps every reserved member that fits, then the marker, within any cap', () => {
    const reserved = toAttributeFragments({ trace_id: 't'.repeat(32), span_id: 's'.repeat(16) })
    const others = [toAttributeFragments({ a: 1, b: 'x'.repeat(40), c: 'y'.repeat(7) })]
    const bytes = (json: string) => new TextEncoder().encode(json).byteLength
    const reservedOnly = (keys: string[]) =>
      bytes(
        JSON.stringify(
          Object.fromEntries(
            keys.map((key) => [key, key === 'trace_id' ? 't'.repeat(32) : 's'.repeat(16)]),
          ),
        ),
      )
    for (let cap = 2; cap <= 200; cap += 1) {
      const json = composeAttributesJson(others, cap, reserved)
      expect(bytes(json)).toBeLessThanOrEqual(cap)
      const parsed = JSON.parse(json)
      const fullFits = bytes(composeAttributesJson(others, 10_000, reserved)) <= cap
      if (reservedOnly(['trace_id']) <= cap) expect(parsed.trace_id).toBe('t'.repeat(32))
      if (reservedOnly(['trace_id', 'span_id']) <= cap) expect(parsed.span_id).toBe('s'.repeat(16))
      if (!fullFits && Object.keys(parsed).some((key) => !key.endsWith('_id'))) {
        expect(parsed._truncated).toBe(true)
      }
    }
  })

  it('keeps first members ahead of reserved ones, which never displace them, within any cap', () => {
    const first = ['env', 'fp', 'absent']
    const reserved = toAttributeFragments({ trace_id: 't'.repeat(32), span_id: 's'.repeat(16) })
    const resource = toAttributeFragments({ env: 'é'.repeat(9), z: 1 })
    const record = toAttributeFragments({ fp: 'f'.repeat(32), a: 1, b: 'x'.repeat(40) })
    const bytes = (json: string) => new TextEncoder().encode(json).byteLength
    const firstKept = (json: string) => first.filter((key) => key in JSON.parse(json))
    for (let cap = 2; cap <= 260; cap += 1) {
      const json = composeAttributesJson([resource, record], cap, reserved, first)
      expect(bytes(json)).toBeLessThanOrEqual(cap)
      const withoutReserved = composeAttributesJson([resource, record], cap, [], first)
      expect(firstKept(json)).toEqual(firstKept(withoutReserved))
      if (bytes('{"env":"ééééééééé"}') <= cap) expect(JSON.parse(json).env).toBe('é'.repeat(9))
    }
    const exempt = toAttributeFragments({ a: 1, env: 'é'.repeat(30), b: 2, c: 3 }, 13, first)
    expect(exempt.map((fragment) => fragment.key)).toEqual(['env', 'a', 'b'])
  })
})
