import { describe, expect, it } from 'vitest'
import { ACTOR, createHarness, install, T0 } from './test/harness'
import type { SlackBlock } from './types'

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

async function setup() {
  const h = await createHarness()
  const ref = await install(h)
  return { ...h, ref }
}

function input(h: Awaited<ReturnType<typeof setup>>, name: string) {
  return {
    ...h.ref,
    address: { kind: 'channel' as const, slackChannelId: 'C123', mention: { user, name } },
    message: { text: 'Hello' },
  }
}
function full(last: SlackBlock): SlackBlock[] {
  return [...Array.from({ length: 49 }, (): SlackBlock => ({ type: 'divider' })), last]
}

function linkOidc(h: Awaited<ReturnType<typeof setup>>) {
  h.sqlite
    .prepare(
      "INSERT INTO slack_user_links (installation_id, org_id, user_id, team_id, issuer, subject, slack_user_id, created_at, updated_at) VALUES (?, ?, ?, 'T1', 'https://slack.com', 'UOIDC', 'UOIDC', ?, ?)",
    )
    .run(h.ref.installationId, ACTOR.orgId, ACTOR.userId, T0, T0)
}

describe('mention wire seals', () => {
  it('treats a null profile email as absent and does not retry', async () => {
    const h = await setup()
    h.fake.on('users.lookupByEmail', info('U1', { profile: { email } }))
    h.fake.on('users.info', info('U1', { profile: { email: null } }))
    h.fake.on('chat.postMessage', delivered)
    expect(await h.slack.postMessage(input(h, 'Ada'))).toMatchObject({ status: 'ok' })
    expect(h.fake.of('chat.postMessage')[0]?.json).toMatchObject({ text: 'Ada Hello' })
    expect(h.fake.of('users.info')).toHaveLength(1)
    expect(JSON.stringify(h.fake.of('chat.postMessage')[0]?.json)).not.toContain('<@')
  })

  it('refuses a payload that would post the known email', async () => {
    const h = await setup()
    linkOidc(h)
    h.fake.on('users.info', info('UOIDC', { profile: { email } }))
    h.fake.on('chat.postMessage', delivered)
    const leaked = {
      ...input(h, 'Ada'),
      message: { text: `Hello\n<https://app.example.test/?q=${email}|Open>` },
    }
    expect(await h.slack.postMessage(leaked)).toMatchObject({
      status: 'permanent',
      code: 'payload_invalid',
    })
    expect(h.fake.of('chat.postMessage')).toHaveLength(0)
  })

  it('refuses a block id that would emit a mention token', async () => {
    const h = await setup()
    h.fake.on('chat.postMessage', delivered)
    expect(
      await h.slack.postMessage({
        ...h.ref,
        address: { kind: 'channel', slackChannelId: 'C123' },
        message: { text: 'Hello', blocks: [{ type: 'divider', block_id: '<!channel>' }] },
      }),
    ).toMatchObject({ status: 'permanent', code: 'payload_invalid' })
    expect(h.fake.of('chat.postMessage')).toHaveLength(0)
  })
  it('neutralizes a broadcast in a fallback name without forcing verbatim', async () => {
    const h = await setup()
    h.fake.on('chat.postMessage', delivered)
    const blocks = full({
      type: 'section',
      text: { type: 'mrkdwn', text: 'Hi', verbatim: false },
    })
    const unverified = { user: { ...user, emailVerified: false }, name: 'Ops @here' }
    expect(
      await h.slack.postMessage({
        ...h.ref,
        address: { kind: 'channel', slackChannelId: 'C123', mention: unverified },
        message: { text: 'Hello', blocks },
      }),
    ).toMatchObject({ status: 'ok' })
    const body = JSON.stringify(h.fake.of('chat.postMessage')[0]?.json)
    expect(body).toContain('＠here')
    expect(body).not.toContain('@here')
    expect(body).toContain('"verbatim":false')
  })

  it('shows the fallback name when every block is already used', async () => {
    const h = await setup()
    h.fake.on('chat.postMessage', delivered)
    const blocks = full({ type: 'section', text: { type: 'plain_text', text: 'Hi' } })
    expect(
      await h.slack.postMessage({
        ...h.ref,
        address: {
          kind: 'channel',
          slackChannelId: 'C123',
          mention: { user: { ...user, emailVerified: false }, name: 'Ada "AJ" Doe' },
        },
        message: { text: 'Hello', blocks },
      }),
    ).toMatchObject({ status: 'ok' })
    expect(h.fake.of('chat.postMessage')[0]?.json).toMatchObject({ text: 'Ada "AJ" Doe Hello' })
    expect(JSON.stringify(h.fake.of('chat.postMessage')[0]?.json)).not.toContain('<@')
    expect(h.audit.at(-1)?.action).toBe('slack.mention_unavailable')
  })

  it('refuses a trimmed or percent-encoded email and accepts a blank one', async () => {
    const h = await setup()
    h.fake.on('chat.postMessage', delivered)
    const send = (mentionUser: typeof user, text: string) =>
      h.slack.postMessage({
        ...h.ref,
        address: {
          kind: 'channel',
          slackChannelId: 'C123',
          mention: { user: mentionUser, name: 'Ada' },
        },
        message: { text },
      })
    const absent = { ...user, emailVerified: false }
    expect(await send({ ...absent, email: ` ${email} ` }, `Contact: ${email}.`)).toMatchObject({
      status: 'permanent',
      code: 'payload_invalid',
    })
    expect(await send(absent, 'See member%40example.test')).toMatchObject({
      status: 'permanent',
      code: 'payload_invalid',
    })
    expect(
      await send({ ...absent, email: 'member+ops@example.test' }, 'q=member%2Bops%40example.test'),
    ).toMatchObject({ status: 'permanent', code: 'payload_invalid' })
    expect(
      await send({ ...absent, email: 'sales&ops@example.test' }, 'sales&amp;ops@example.test'),
    ).toMatchObject({ status: 'permanent', code: 'payload_invalid' })
    for (const [address, text] of [
      ['member%61@example.test', 'Contact member%61@example.test'],
      ['memberA@example.test', 'See member%41@example.test'],
      ['café@example.test', 'See caf%C3%A9@example.test'],
    ] as const) {
      expect(await send({ ...absent, email: address }, text)).toMatchObject({
        status: 'permanent',
        code: 'payload_invalid',
      })
    }
    expect(h.fake.of('chat.postMessage')).toHaveLength(0)
    expect(await send({ ...user, email: '   ', emailVerified: false }, 'Hello')).toMatchObject({
      status: 'ok',
    })
    expect(h.fake.of('chat.postMessage')[0]?.json).toMatchObject({ text: 'Ada Hello' })
  })

  it('posts the name when a cached hint then sees a null profile email', async () => {
    const h = await setup()
    h.fake.on('users.lookupByEmail', info('U1', { profile: { email } }))
    h.fake.on('users.lookupByEmail', { status: 429, headers: { 'Retry-After': '7' } })
    h.fake.on('users.info', info('U1', { profile: { email } }))
    h.fake.on('users.info', info('U1', { profile: { email: null } }))
    h.fake.on('chat.postMessage', delivered)
    h.fake.on('chat.postMessage', delivered)
    expect(await h.slack.postMessage(input(h, 'Ada'))).toMatchObject({ status: 'ok' })
    expect(await h.slack.postMessage(input(h, 'Ada'))).toMatchObject({ status: 'ok' })
    expect(h.fake.of('users.lookupByEmail')).toHaveLength(1)
    expect(h.fake.of('chat.postMessage').at(-1)?.json).toMatchObject({ text: 'Ada Hello' })
    expect(await h.slack.postMessage(input(h, 'Ada'))).toMatchObject({ status: 'retryable' })
    expect(h.fake.of('users.lookupByEmail')).toHaveLength(2)
  })

  it('keeps an @here path in a channel link and a direct-message link', async () => {
    const href = 'https://app.example.test/docs/@here'
    const bare = 'https://app.example.test/bare/@here'
    const header = `${'x'.repeat(143)}<!here>`
    const message = {
      text: `Hello\n<${href}|Open> <!date^1700000000^{date_short}|Nov 14> ${bare}`,
      blocks: [
        { type: 'header' as const, text: { type: 'plain_text' as const, text: header } },
        {
          type: 'context' as const,
          elements: [{ type: 'plain_text' as const, text: 'Review @here' }],
        },
        { type: 'section' as const, text: { type: 'mrkdwn' as const, text: `<${href}|Open>` } },
      ],
    }
    const h = await setup()
    linkOidc(h)
    h.fake.on('chat.postMessage', delivered)
    h.fake.on('chat.postMessage', delivered)
    h.fake.on('conversations.open', { body: { ok: true, channel: { id: 'D987' } } })
    h.fake.on('users.info', info('UOIDC', { profile: { email } }))
    await h.slack.postMessage({
      ...h.ref,
      address: { kind: 'channel', slackChannelId: 'C123' },
      message,
    })
    await h.slack.postMessage({
      ...h.ref,
      address: { kind: 'user', user },
      message,
    })
    for (const call of h.fake.of('chat.postMessage')) {
      const body = JSON.stringify(call.json)
      for (const part of [href, bare, header, 'Review @here']) expect(body).toContain(part)
      expect(body).toContain('<!date^1700000000^{date_short}|Nov 14>')
      expect(body).not.toContain('＠here')
    }
  })
  it('seals a nested broadcast and does not post a truncated identity', async () => {
    const h = await setup()
    h.fake.on('chat.postMessage', delivered)
    h.fake.on('users.lookupByEmail', { body: { ok: true } })
    await h.slack.postMessage({
      ...h.ref,
      address: { kind: 'channel', slackChannelId: 'C123' },
      message: { text: '<!channel|ops> <https://app.example.test|<!subteam^S123>' },
    })
    const posted = JSON.stringify(h.fake.of('chat.postMessage')[0]?.json)
    expect(posted).not.toMatch(/<!channel|<!subteam/)
    expect(h.fake.of('chat.postMessage')).toHaveLength(1)
    expect(await h.slack.postMessage(input(h, 'Ada'))).toMatchObject({
      status: 'retryable',
      code: 'invalid_response',
    })
  })
  it('omits an encoded email name instead of aborting', async () => {
    const h = await setup()
    h.fake.on('chat.postMessage', delivered)
    expect(
      await h.slack.postMessage({
        ...h.ref,
        address: {
          kind: 'channel',
          slackChannelId: 'C123',
          mention: { user: { ...user, emailVerified: false }, name: 'Member%40example.test' },
        },
        message: { text: 'Hello' },
      }),
    ).toMatchObject({ status: 'ok' })
    expect(h.fake.of('chat.postMessage')[0]?.json).toMatchObject({ text: 'Hello' })
    expect(h.audit.at(-1)?.action).toBe('slack.mention_unavailable')
  })

  it('does not claim a mention that only appears in plain text', async () => {
    const h = await setup()
    linkOidc(h)
    h.fake.on('users.info', info('UOIDC', { profile: { email } }))
    h.fake.on('chat.postMessage', delivered)
    const blocks = full({ type: 'section', text: { type: 'plain_text', text: 'See <@UOIDC>' } })
    expect(
      await h.slack.postMessage({
        ...h.ref,
        address: { kind: 'channel', slackChannelId: 'C123', mention: { user, name: 'Ada' } },
        message: { text: 'Hello', blocks },
      }),
    ).toMatchObject({ status: 'ok' })
    expect(h.audit.at(-1)?.action).toBe('slack.mention_unavailable')
    expect(h.fake.of('chat.postMessage')[0]?.json).toMatchObject({ text: 'Ada Hello' })
  })

  it('refuses instead of dropping the name when no surface can hold it', async () => {
    const h = await setup()
    h.fake.on('chat.postMessage', delivered)
    const blocks = full({ type: 'divider' })
    const text = `<https://app.example.test/${'a'.repeat(3967)}|Open>`
    expect(
      await h.slack.postMessage({
        ...h.ref,
        address: {
          kind: 'channel',
          slackChannelId: 'C123',
          mention: { user: { ...user, emailVerified: false }, name: 'divider' },
        },
        message: { text, blocks },
      }),
    ).toMatchObject({ status: 'permanent', code: 'payload_invalid' })
    expect(h.fake.of('chat.postMessage')).toHaveLength(0)
  })
})
