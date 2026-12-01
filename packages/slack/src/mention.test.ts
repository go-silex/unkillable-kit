import { describe, expect, it } from 'vitest'
import { createSlackNotificationChannel } from './notifications'
import { ACTOR, createHarness, install, T0 } from './test/harness'

const email = 'member@example.test'
const user = { id: ACTOR.userId, email, emailVerified: true }
const delivered = { body: { ok: true, channel: 'C123', ts: '1712345678.012345' } }

function info(id: string, overrides: Record<string, unknown> = {}) {
  return {
    body: {
      ok: true,
      user: {
        id,
        team_id: 'T1',
        deleted: false,
        is_bot: false,
        is_app_user: false,
        ...overrides,
      },
    },
  }
}

function lookup(id: string) {
  return info(id, { profile: { email } })
}

async function setup() {
  const h = await createHarness()
  const ref = await install(h)
  return { ...h, ref }
}

function link(h: Awaited<ReturnType<typeof setup>>) {
  h.sqlite
    .prepare(
      "INSERT INTO slack_user_links (installation_id, org_id, user_id, team_id, issuer, subject, slack_user_id, created_at, updated_at) VALUES (?, ?, ?, 'T1', 'https://slack.com', 'UOIDC', 'UOIDC', ?, ?)",
    )
    .run(h.ref.installationId, ACTOR.orgId, ACTOR.userId, T0, T0)
}

function input(
  h: Awaited<ReturnType<typeof setup>>,
  mention: { user: typeof user; name: string | null },
) {
  return {
    ...h.ref,
    address: { kind: 'channel' as const, slackChannelId: 'C123', mention },
    message: { text: 'Hello' },
  }
}

function posted(h: Awaited<ReturnType<typeof setup>>) {
  return h.fake.of('chat.postMessage')[0]?.json
}

describe('channel mention', () => {
  it('mentions the OIDC link after users.info even when the email differs', async () => {
    const h = await setup()
    link(h)
    h.fake.on('users.info', info('UOIDC', { profile: { email: 'moved@example.test' } }))
    h.fake.on('chat.postMessage', delivered)
    const mention = { user: { ...user, email: 'other@example.test' }, name: 'Ada' }
    expect(await h.slack.postMessage(input(h, mention))).toEqual({
      status: 'ok',
      value: { channelId: 'C123', ts: '1712345678.012345' },
    })
    expect(h.fake.calls.map((call) => call.method)).toEqual([
      'oauth.v2.access',
      'users.info',
      'chat.postMessage',
    ])
    expect(h.fake.of('users.info')[0]?.form).toEqual({ user: 'UOIDC' })
    expect(posted(h)).toEqual({
      channel: 'C123',
      text: '<@UOIDC> Hello',
      parse: 'none',
      unfurl_links: false,
      unfurl_media: false,
    })
    expect(h.audit.at(-1)).toEqual({
      action: 'slack.user_mentioned',
      orgId: ACTOR.orgId,
      installationId: h.ref.installationId,
      actorUserId: null,
      subjectUserId: ACTOR.userId,
      meta: { generation: h.ref.generation },
    })
    expect(JSON.stringify({ post: posted(h), audit: h.audit })).not.toContain(email)
    expect(JSON.stringify({ post: posted(h), audit: h.audit })).not.toContain('other@example.test')
  })

  it('mentions the verified email only after lookup and users.info', async () => {
    const h = await setup()
    h.fake.on('users.lookupByEmail', lookup('U1'))
    h.fake.on('users.info', info('U1', { profile: { email } }))
    h.fake.on('chat.postMessage', delivered)
    expect(await h.slack.postMessage(input(h, { user, name: 'Ada' }))).toMatchObject({
      status: 'ok',
    })
    expect(h.fake.calls.map((call) => call.method)).toEqual([
      'oauth.v2.access',
      'users.lookupByEmail',
      'users.info',
      'chat.postMessage',
    ])
    expect(h.fake.of('users.info')[0]?.form).toEqual({ user: 'U1' })
    expect(posted(h)).toMatchObject({ text: '<@U1> Hello' })
    expect(JSON.stringify({ post: posted(h), audit: h.audit })).not.toContain(email)
  })

  it.each([
    ['deactivated', info('UOIDC', { deleted: true })],
    ['another id', info('UOTHER')],
    ['a bot', info('UOIDC', { is_bot: true })],
    ['another workspace', info('UOIDC', { team_id: 'T9' })],
    ['gone', { body: { ok: false, error: 'user_not_found' } }],
  ] as const)('posts the escaped name when users.info shows %s', async (_label, answer) => {
    const h = await setup()
    link(h)
    h.fake.on('users.info', answer)
    h.fake.on('chat.postMessage', delivered)
    expect(await h.slack.postMessage(input(h, { user, name: 'Ada' }))).toMatchObject({
      status: 'ok',
    })
    expect(posted(h)).toMatchObject({ text: 'Ada Hello' })
    expect(JSON.stringify(posted(h))).not.toContain('<@')
    expect(JSON.stringify({ post: posted(h), audit: h.audit })).not.toContain(email)
    expect(h.audit.at(-1)?.action).toBe('slack.mention_unavailable')
  })

  it('does not replace an absent name with the email', async () => {
    const h = await setup()
    h.fake.on('chat.postMessage', delivered)
    const unverified = { user: { ...user, emailVerified: false }, name: null }
    expect(await h.slack.postMessage(input(h, unverified))).toMatchObject({ status: 'ok' })
    expect(h.fake.of('users.info')).toHaveLength(0)
    expect(h.fake.of('users.lookupByEmail')).toHaveLength(0)
    expect(posted(h)).toEqual({
      channel: 'C123',
      text: 'Hello',
      parse: 'none',
      unfurl_links: false,
      unfurl_media: false,
    })
    expect(JSON.stringify({ post: posted(h), audit: h.audit })).not.toContain(email)
  })

  it('posts the escaped name when the email cannot be an identity key', async () => {
    const h = await setup()
    h.fake.on('chat.postMessage', delivered)
    const oversize = {
      user: { id: ACTOR.userId, email: 'x'.repeat(321), emailVerified: true },
      name: 'Ada',
    }
    expect(await h.slack.postMessage(input(h, oversize))).toMatchObject({ status: 'ok' })
    expect(h.fake.of('users.info')).toHaveLength(0)
    expect(h.fake.of('users.lookupByEmail')).toHaveLength(0)
    expect(posted(h)).toMatchObject({ text: 'Ada Hello' })
    expect(JSON.stringify({ post: posted(h), audit: h.audit })).not.toContain('x'.repeat(321))
  })

  it('escapes a display name so it cannot ping the channel', async () => {
    const h = await setup()
    h.fake.on('chat.postMessage', delivered)
    const name = 'A & <!channel> <!here> <!everyone> <!subteam^S1|ops>'
    const unverified = { user: { ...user, emailVerified: false }, name }
    expect(await h.slack.postMessage(input(h, unverified))).toMatchObject({ status: 'ok' })
    const body = JSON.stringify(posted(h))
    expect(body).toContain(
      'A &amp; &lt;!channel&gt; &lt;!here&gt; &lt;!everyone&gt; &lt;!subteam^S1|ops&gt;',
    )
    expect(body).not.toContain('<!')
    expect(body).not.toContain(email)
  })

  it.each([
    [
      'a 429',
      { status: 429, headers: { 'Retry-After': '7' } },
      {
        status: 'retryable',
        code: 'rate_limited',
        providerCode: 'ratelimited',
        retryAfterSeconds: 7,
      },
    ],
    [
      'a 503',
      { status: 503 },
      {
        status: 'retryable',
        code: 'provider_unavailable',
        providerCode: 'http_503',
      },
    ],
    ['a network failure', 'network', { status: 'retryable', code: 'network_error' }],
  ] as const)('posts nothing on %s from users.info', async (_label, answer, expected) => {
    const h = await setup()
    link(h)
    h.fake.on('users.info', answer)
    h.fake.on('chat.postMessage', delivered)
    expect(await h.slack.postMessage(input(h, { user, name: 'Ada' }))).toEqual(expected)
    expect(h.fake.of('chat.postMessage')).toHaveLength(0)
    expect(h.audit.some((event) => event.action === 'slack.user_mentioned')).toBe(false)
  })

  it('refuses an input that carries a Slack user id before any provider call', async () => {
    const h = await setup()
    const address = {
      kind: 'channel' as const,
      slackChannelId: 'C123',
      mention: { user: { ...user, slackUserId: 'U1' }, name: 'Ada' },
    }
    expect(await h.slack.postMessage({ ...h.ref, address, message: { text: 'Hello' } })).toEqual({
      status: 'permanent',
      code: 'payload_invalid',
    })
    expect(h.fake.calls.map((call) => call.method)).toEqual(['oauth.v2.access'])
  })

  it('keeps the channel link and does not look up the email when the OIDC link wins', async () => {
    const h = await setup()
    link(h)
    h.fake.on('users.info', info('UOIDC'))
    h.fake.on('chat.postMessage', delivered)
    const channel = createSlackNotificationChannel({
      slack: h.slack,
      allowedAppOrigins: ['https://app.example.test'],
    })
    expect(
      await channel.send({
        orgId: h.ref.orgId,
        deliveryId: 'del-1',
        installationId: h.ref.installationId,
        generation: h.ref.generation,
        target: { kind: 'channel', slackChannelId: 'C123', mention: { user, name: 'Ada' } },
        message: {
          message: { text: 'Hello' },
          link: { href: 'https://app.example.test/items/1', label: 'Open' },
        },
      }),
    ).toEqual({ status: 'sent' })
    expect(posted(h)).toMatchObject({
      text: '<@UOIDC> Hello\n<https://app.example.test/items/1|Open>',
    })
    expect(h.fake.of('users.lookupByEmail')).toHaveLength(0)
    expect(JSON.stringify(posted(h))).not.toContain(email)
  })

  it('posts the name when the profile email no longer matches', async () => {
    const h = await setup()
    h.fake.on('users.lookupByEmail', lookup('U1'))
    h.fake.on('users.info', info('U1', { profile: { email: 'other@example.test' } }))
    h.fake.on('chat.postMessage', delivered)
    expect(await h.slack.postMessage(input(h, { user, name: 'Ada' }))).toMatchObject({
      status: 'ok',
    })
    expect(posted(h)).toMatchObject({ text: 'Ada Hello' })
    expect(JSON.stringify(posted(h))).not.toContain('<@')
    expect(JSON.stringify({ post: posted(h), audit: h.audit })).not.toContain(email)
  })

  it('omits a display name that contains the email', async () => {
    const h = await setup()
    h.fake.on('chat.postMessage', delivered)
    const named = { user: { ...user, emailVerified: false }, name: `Ada ${email}` }
    expect(await h.slack.postMessage(input(h, named))).toMatchObject({ status: 'ok' })
    expect(posted(h)).toMatchObject({ text: 'Hello' })
    expect(JSON.stringify({ post: posted(h), audit: h.audit })).not.toContain(email)
  })

  it('does not forward a caller broadcast or user mention', async () => {
    const h = await setup()
    h.fake.on('chat.postMessage', delivered)
    const blocks = [
      { type: 'section' as const, text: { type: 'mrkdwn' as const, text: '@here <!everyone>' } },
    ]
    const message = { text: 'Hello <!channel> <@U123>', blocks }
    expect(
      await h.slack.postMessage({
        ...h.ref,
        address: { kind: 'channel', slackChannelId: 'C123' },
        message,
      }),
    ).toMatchObject({ status: 'ok' })
    const body = JSON.stringify(posted(h))
    expect(body).not.toContain('<!')
    expect(body).not.toContain('<@')
    expect(body).toContain('＠here')
    expect(body).not.toContain('"verbatim":true')
  })
})
