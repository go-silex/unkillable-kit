import { describe, expect, it, vi } from 'vitest'
import { classifyProviderError, parseRetryAfter } from './failures'
import { callSlack } from './http'
import { payloadLeaksEmail, sealSlackText } from './seal'
import { GENERATED } from './test/harness'

const bot = { kind: 'bot', token: GENERATED.botCredential } as const
const call = (response: Response) =>
  callSlack(async () => response, 'conversations.info', bot, { form: { channel: 'C123' } })

describe('Slack Web API transport', () => {
  it.each([
    [
      'conversations.info',
      { form: { channel: 'C123', test: '+ &=' } },
      'application/x-www-form-urlencoded',
      'channel=C123&test=%2B+%26%3D',
    ],
    [
      'chat.postMessage',
      { json: { channel: 'C123', text: 'a+b' } },
      'application/json; charset=utf-8',
      '{"channel":"C123","text":"a+b"}',
    ],
  ] as const)(
    'posts %s to Slack without following redirects',
    async (method, body, contentType, expectedBody) => {
      const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ ok: true, detail: 'keep' }))
      expect(await callSlack(fetchImpl, method, bot, body)).toEqual({
        kind: 'ok',
        body: { ok: true, detail: 'keep' },
      })
      expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
        `https://slack.com/api/${method}`,
        expect.objectContaining({
          method: 'POST',
          redirect: 'error',
          body: expectedBody,
          headers: {
            authorization: `Bearer ${GENERATED.botCredential}`,
            'content-type': contentType,
          },
        }),
      )
    },
  )

  it('discards thrown request details', async () => {
    const detail = `Bearer ${GENERATED.botCredential} appears in the thrown error`
    const result = await callSlack(
      async () => {
        throw new Error(detail)
      },
      'auth.revoke',
      bot,
      { form: {} },
    )
    expect(result).toEqual({
      kind: 'failure',
      failure: { status: 'retryable', code: 'network_error' },
    })
    expect(JSON.stringify(result)).not.toContain(GENERATED.botCredential)
  })

  it.each([408, 500, 503])('treats HTTP %i as retryable even with an ok body', async (status) => {
    expect(await call(Response.json({ ok: true }, { status }))).toEqual({
      kind: 'failure',
      failure: {
        status: 'retryable',
        code: 'provider_unavailable',
        providerCode: `http_${status}`,
      },
    })
  })

  it.each([400, 403, 404])(
    'treats HTTP %i as permanent without reflecting its body',
    async (status) => {
      expect(await call(new Response(GENERATED.botCredential, { status }))).toEqual({
        kind: 'failure',
        failure: { status: 'permanent', code: 'provider_error', providerCode: `http_${status}` },
      })
    },
  )

  it.each(['not JSON', '{}', '{"ok":"true"}'])(
    'refuses an invalid HTTP 200 envelope: %s',
    async (body) => {
      expect(await call(new Response(body))).toEqual({
        kind: 'failure',
        failure: { status: 'retryable', code: 'invalid_response' },
      })
    },
  )

  it('preserves a minimum above 24 hours from an HTTP 200 ratelimited answer', async () => {
    expect(
      await call(
        Response.json({ ok: false, error: 'ratelimited' }, { headers: { 'Retry-After': '86401' } }),
      ),
    ).toEqual({ kind: 'error', error: 'ratelimited', retryAfterSeconds: 86401 })
  })
})

describe('provider diagnostics', () => {
  it.each([
    ['0', 1],
    ['00', 1],
    ['0000000000000000000012', 12],
    ['0000000000000000086401', 86401],
    ['12', 12],
    ['9007199254740991', 9007199254740991],
    ['9007199254740992', undefined],
    ['-1', undefined],
    ['1.5', undefined],
    ['abc', undefined],
    ['9'.repeat(100), undefined],
    [null, undefined],
  ] as const)('parses Retry-After %s as %s', (header, expected) => {
    expect(parseRetryAfter(header)).toBe(expected)
  })

  it.each([
    ['service_unavailable', 'retryable', 'provider_unavailable'],
    ['internal_error', 'retryable', 'provider_unavailable'],
    ['fatal_error', 'retryable', 'provider_unavailable'],
    ['request_timeout', 'retryable', 'provider_unavailable'],
    ['channel_not_found', 'permanent', 'destination_invalid'],
    ['is_archived', 'permanent', 'destination_invalid'],
    ['not_in_channel', 'permanent', 'destination_invalid'],
    ['restricted_action', 'permanent', 'destination_invalid'],
    ['no_permission', 'permanent', 'destination_invalid'],
    ['user_not_found', 'permanent', 'destination_invalid'],
    ['missing_scope', 'permanent', 'missing_scope'],
    ['invalid_blocks', 'permanent', 'payload_invalid'],
    ['invalid_arguments', 'permanent', 'payload_invalid'],
    ['no_text', 'permanent', 'payload_invalid'],
    ['invalid_cursor', 'permanent', 'provider_error'],
    ['team_access_not_granted', 'permanent', 'provider_error'],
  ])('classifies %s as %s/%s', (providerCode, status, code) => {
    expect(classifyProviderError(providerCode)).toEqual({ status, code, providerCode })
  })

  it.each([
    '',
    'UPPERCASE',
    'with-dash',
    'with whitespace',
    'a'.repeat(65),
    GENERATED.botCredential,
    // Well-formed but undocumented: a hex secret echoed as an error code must not leave.
    crypto.randomUUID().replaceAll('-', ''),
    'unfamiliar_error',
  ])('scrubs malformed or undocumented provider code %#', (raw) => {
    expect(classifyProviderError(raw)).toEqual({
      status: 'permanent',
      code: 'provider_error',
      providerCode: 'unknown_error',
    })
  })

  it('uses the rate-limit hint only when available', () => {
    const base = { status: 'retryable', code: 'rate_limited', providerCode: 'ratelimited' }
    expect(classifyProviderError('ratelimited')).toEqual(base)
    expect(classifyProviderError('ratelimited', 86401)).toEqual({
      ...base,
      retryAfterSeconds: 86401,
    })
  })
})

describe('slack text seal', () => {
  it('seals a mention opener inside a date fallback and keeps a plain date', () => {
    expect(sealSlackText('<!date^1^{d}|<!channel>>')).not.toContain('<!channel')
    expect(sealSlackText('<!date^1700000000^{date_short}|Nov 14>')).toContain('Nov 14>')
  })

  it('keeps an uppercase bare URL path', () => {
    const bare = 'HTTPS://app.example.test/bare/@here'
    expect(sealSlackText(bare)).toBe(bare)
  })

  it('finds a quoted email and one hidden by an invalid percent byte', () => {
    expect(payloadLeaksEmail('"ada"@example.test', { text: 'Contact "ada"@example.test' })).toBe(
      true,
    )
    expect(
      payloadLeaksEmail('member@example.test', {
        text: 'https://app.example.test/?q=%FF%6Dember%40example.test',
      }),
    ).toBe(true)
  })
})
