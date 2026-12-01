import { describe, expect, it, vi } from 'vitest'
import { classifyProviderError, parseRetryAfter } from './failures'
import { callSlack } from './http'
import { sealCallerMessage } from './mention'
import { payloadLeaksEmail, sealSlackText } from './seal'
import { ACTOR, createHarness, GENERATED, install, T0 } from './test/harness'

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
    expect(sealSlackText('<!date^1^{d}^<!channel|ops>')).not.toContain('<!channel')
    expect(sealSlackText('<!date^1^{d}^<@U012>|x>')).not.toContain('<@U')
    const linked = '<!date^1700000000^{date_short}^HTTPS://app.example.test/docs/@here|Nov 14>'
    expect(sealSlackText(linked)).toContain('docs/@here')
    expect(sealSlackText(linked)).not.toContain('＠here')
    const hostile = '<!date^1700000000^{date_short}^https://app.example.test/<!subteam^S123|ops>'
    expect(sealSlackText(hostile)).not.toContain('<!subteam')
  })
  it('keeps an uppercase bare URL path', () => {
    const bare = 'HTTPS://app.example.test/bare/@here'
    expect(sealSlackText(bare)).toBe(bare)
  })
  it('finds a quoted local part and a percent-encoded address', () => {
    const quoted = '"ada"@example.test'
    expect(payloadLeaksEmail(quoted, { text: 'Contact ada@example.test' })).toBe(true)
    const encoded = '"ada%22"@example.test'
    expect(payloadLeaksEmail(encoded, { text: 'Contact ada%22@example.test' })).toBe(true)
    expect(payloadLeaksEmail(encoded, { text: 'Contact ada"@example.test' })).toBe(true)
    expect(
      payloadLeaksEmail('member@example.test', {
        text: 'https://app.example.test/?q=%FF%6Dember%40example.test',
      }),
    ).toBe(true)
    expect(payloadLeaksEmail('ada@example.test', { text: 'Contact "ada"@example.test' })).toBe(true)
    expect(
      payloadLeaksEmail('ada@example.test', { text: 'Contact %22ada%22%40example.test' }),
    ).toBe(true)
    expect(
      payloadLeaksEmail('ada%2B@example.test', { text: 'Contact "ada%2B"@example.test' }),
    ).toBe(true)
    expect(payloadLeaksEmail('ada@example.test', { text: 'Contact "a\\da"@example.test' })).toBe(
      true,
    )
    expect(payloadLeaksEmail('café@example.test', { q: '%FF%22caf%C3%A9%22%40example.test' })).toBe(
      true,
    )
  })
  it('forces verbatim on caller mrkdwn', () => {
    const sealed = sealCallerMessage({
      text: 'Hi',
      blocks: [{ type: 'section', text: { type: 'mrkdwn', text: 'Review @ops' } }],
    })
    expect(sealed?.blocks?.[0]).toMatchObject({ text: { verbatim: true, text: 'Review @ops' } })
  })
})
describe('email mention binding', () => {
  it('does not mention an email match after an OIDC link commits', async () => {
    const h = await createHarness()
    const ref = await install(h)
    const user = { id: ACTOR.userId, email: 'member@example.test', emailVerified: true }
    const found = {
      body: {
        ok: true,
        user: {
          id: 'U1',
          team_id: 'T1',
          deleted: false,
          is_bot: false,
          is_app_user: false,
          profile: { email: user.email },
        },
      },
    }
    const delivered = { body: { ok: true, channel: 'C123', ts: '1.2' } }
    h.fake.on('users.lookupByEmail', found)
    h.fake.on('users.info', found)
    h.fake.on('chat.postMessage', delivered)
    const bind = (id: string) => {
      h.sqlite.prepare('DELETE FROM slack_user_links').run()
      h.fake.on('users.info', () => {
        h.sqlite
          .prepare(
            'INSERT OR IGNORE INTO slack_user_links (installation_id, org_id, user_id, team_id, issuer, subject, slack_user_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
          )
          .run(
            ref.installationId,
            ACTOR.orgId,
            ACTOR.userId,
            'T1',
            'https://slack.com',
            id,
            id,
            T0,
            T0,
          )
        return found
      })
    }
    const send = async () => {
      await h.slack.postMessage({
        ...ref,
        address: { kind: 'channel', slackChannelId: 'C123', mention: { user, name: 'Ada' } },
        message: { text: 'Hello' },
      })
      return JSON.stringify(h.fake.of('chat.postMessage').at(-1)?.json)
    }
    for (const id of ['U2', 'U1']) {
      bind(id)
      const posted = await send()
      expect(posted).not.toContain('<@U1>')
      expect(posted).toContain('Ada')
    }
  })

  it('treats an omitted DM profile email as no match', async () => {
    const h = await createHarness()
    const ref = await install(h)
    const slackUser = {
      id: 'U1',
      team_id: 'T1',
      deleted: false,
      is_bot: false,
      is_app_user: false,
      profile: {},
    }
    h.fake.on('users.lookupByEmail', { body: { ok: true, user: slackUser } })
    const member = { id: ACTOR.userId, email: 'member@example.test', emailVerified: true as const }
    const sent = await h.slack.postMessage({
      ...ref,
      address: { kind: 'user', user: member },
      message: { text: 'Hello' },
    })
    expect(sent).toEqual({ status: 'permanent', code: 'identity_unavailable' })
  })
})
