import { describe, expect, it } from 'vitest'
import { createSlackNotificationChannel, type SlackOrganizationMention } from './notifications'
import { ACTOR, createHarness, GENERATED, install, T0 } from './test/harness'
import type { Slack, SlackAppUser, SlackReceipt } from './types'

const origin = 'https://app.example.test'
const email = 'member@example.test'
const member: SlackAppUser = { id: ACTOR.userId, email, emailVerified: true, name: 'Ada' }
const delivered = { body: { ok: true, channel: 'C123', ts: '1712345678.012345' } }
const typeFlags = { is_channel: true, is_group: false, is_im: false, is_mpim: false }

function slackUser(id: string, profileEmail?: string, patch: Record<string, unknown> = {}) {
  return {
    body: {
      ok: true,
      user: {
        id,
        team_id: 'T1',
        deleted: false,
        is_bot: false,
        is_app_user: false,
        profile: profileEmail === undefined ? {} : { email: profileEmail },
        ...patch,
      },
    },
  }
}

async function ready() {
  const h = await createHarness()
  const ref = await install(h)
  return { ...h, ref }
}

function mention(
  h: Awaited<ReturnType<typeof ready>>,
  user: SlackAppUser = member,
  patch: Partial<{ text: string; href: string; label: string }> = {},
  channelId = 'C123',
  flags: Record<string, boolean> = {},
) {
  const before = h.fake.calls.length
  h.fake.on('conversations.info', {
    body: {
      ok: true,
      channel: { id: channelId, is_private: false, is_archived: false, ...typeFlags, ...flags },
    },
  })
  return h.slack.mentionOnChannel({
    orgId: h.ref.orgId,
    installationId: h.ref.installationId,
    generation: h.ref.generation,
    channelId,
    userId: user.id,
    readAppUser: async () => {
      if (h.fake.calls.length !== before) throw new Error('reader after a provider call')
      return user
    },
    text: patch.text ?? 'A task is waiting',
    link: { href: patch.href ?? `${origin}/items/1`, label: patch.label ?? 'Open' },
    allowedAppOrigins: [origin],
  })
}

function link(h: Awaited<ReturnType<typeof ready>>) {
  h.sqlite
    .prepare(
      "INSERT INTO slack_user_links (installation_id, org_id, user_id, team_id, issuer, subject, slack_user_id, created_at, updated_at) VALUES (?, ?, ?, 'T1', 'https://slack.com', 'UOIDC', 'UOIDC', ?, ?)",
    )
    .run(h.ref.installationId, ACTOR.orgId, ACTOR.userId, T0, T0)
}

function wire(h: Awaited<ReturnType<typeof ready>>) {
  return h.fake.of('chat.postMessage')[0]?.json as {
    text: string
    blocks: Array<{ text: { text: string; verbatim?: boolean } }>
    parse: string
    link_names?: unknown
  }
}

describe('mentionOnChannel', () => {
  it('mentions the OIDC user after one users.info, even when the profile email differs', async () => {
    const h = await ready()
    link(h)
    h.fake.on('users.info', slackUser('UOIDC', 'other@example.test'))
    h.fake.on('chat.postMessage', delivered)
    expect(await mention(h)).toEqual({
      status: 'ok',
      value: { channelId: 'C123', ts: '1712345678.012345' },
    })
    expect(h.fake.of('users.info')).toHaveLength(1)
    expect(h.fake.of('users.lookupByEmail')).toHaveLength(0)
    const posted = wire(h)
    expect(posted.parse).toBe('none')
    expect(posted.link_names).toBeUndefined()
    expect(posted.text).not.toContain('<@')
    expect(posted.blocks[0]?.text).toEqual({
      type: 'mrkdwn',
      text: 'A task is waiting <@UOIDC>',
      verbatim: true,
    })
    expect(JSON.stringify(h.audit)).not.toContain(email)
    expect(JSON.stringify(posted)).not.toContain(GENERATED.botCredential)
    expect(h.audit.at(-1)).toMatchObject({
      action: 'slack.user_mentioned',
      meta: { generation: 1 },
    })
  })

  it('does not fall through to email when the OIDC user is gone', async () => {
    const h = await ready()
    link(h)
    h.fake.on('users.info', { body: { ok: false, error: 'user_not_found' } })
    h.fake.on('chat.postMessage', delivered)
    expect((await mention(h)).status).toBe('ok')
    expect(h.fake.of('users.lookupByEmail')).toHaveLength(0)
    expect(wire(h).blocks[0]?.text.text).toBe('A task is waiting Ada')
    expect(JSON.stringify(wire(h))).not.toContain('<@')
    expect(h.audit.at(-1)?.action).toBe('slack.mention_unavailable')
  })

  it.each([
    ['429', { status: 429, headers: { 'Retry-After': '7' } }, 'rate_limited'],
    ['network', 'network' as const, 'network_error'],
    ['malformed', { body: { ok: true } }, 'invalid_response'],
  ])('posts nothing on users.info %s', async (_label, answer, code) => {
    const h = await ready()
    link(h)
    h.fake.on('users.info', answer)
    expect(await mention(h)).toMatchObject({ status: 'retryable', code })
    expect(h.fake.of('chat.postMessage')).toHaveLength(0)
    expect(h.audit).toHaveLength(1)
  })

  it('calls users.info once on a fresh email match, then only users.info while the hint is fresh', async () => {
    const h = await ready()
    h.fake.on('users.lookupByEmail', () => slackUser('UMAIL', email))
    h.fake.on('users.info', () => slackUser('UMAIL', email))
    h.fake.on('chat.postMessage', () => delivered)
    expect((await mention(h)).status).toBe('ok')
    expect(h.fake.of('users.lookupByEmail')).toHaveLength(1)
    expect(h.fake.of('users.info')).toHaveLength(1)
    expect((await mention(h)).status).toBe('ok')
    expect(h.fake.of('users.lookupByEmail')).toHaveLength(1)
    expect(h.fake.of('users.info')).toHaveLength(2)
    expect(wire(h).blocks[0]?.text.text).toContain('<@UMAIL>')
  })

  it('posts the escaped name without an identity call when the email is unverified', async () => {
    const h = await ready()
    h.fake.on('chat.postMessage', delivered)
    expect((await mention(h, { ...member, emailVerified: false, name: 'Ada @ desk' })).status).toBe(
      'ok',
    )
    expect(h.fake.of('users.info')).toHaveLength(0)
    expect(wire(h).blocks[0]?.text.text).toBe('A task is waiting Ada @ desk')
  })

  it('escapes broadcasts and delimiters, and omits a name that contains the email', async () => {
    const h = await ready()
    link(h)
    h.fake.on('users.info', slackUser('UOIDC', email))
    h.fake.on('chat.postMessage', delivered)
    const result = await mention(
      h,
      { ...member, name: `Ada ${email}` },
      {
        text: 'Hello <!channel|ops> <!subteam^S1|name>',
        label: 'Open|<!here>',
        href: `${origin}/a<b>`,
      },
    )
    expect(result.status).toBe('ok')
    const posted = JSON.stringify(wire(h))
    expect(posted).not.toContain('<!channel')
    expect(posted).not.toContain('<!here')
    expect(posted).not.toContain('<!subteam')
    expect(posted).not.toContain(email)
    expect(posted).toContain('%3C')
    expect(posted).toContain('<@UOIDC>')
    expect(wire(h).blocks.at(-1)?.text.text.split('|')).toHaveLength(2)
  })

  it.each([
    ['text', { text: `see ${email}` }],
    ['label', { label: email }],
    ['href', { href: `${origin}/u/${email}` }],
    ['percent href', { href: `${origin}/u/${encodeURIComponent(email)}` }],
    ['encoded dot', { href: `${origin}/u/member%40example%2etest` }],
    ['malformed percent', { href: `${origin}/items/1?member=member%40example%2Etest&x=%` }],
  ])('refuses a %s that would carry the email and does not call Slack', async (_label, patch) => {
    const h = await ready()
    expect(await mention(h, member, patch)).toEqual({
      status: 'permanent',
      code: 'payload_invalid',
    })
    expect(h.fake.of('users.info')).toHaveLength(0)
    expect(h.fake.of('chat.postMessage')).toHaveLength(0)
  })

  it('refuses a Slack-shaped user id and a pipe in the link', async () => {
    const h = await ready()
    expect(await mention(h, { ...member, id: 'U0123456789' })).toEqual({
      status: 'permanent',
      code: 'payload_invalid',
    })
    expect(await mention(h, member, { href: `${origin}/a|b` })).toEqual({
      status: 'permanent',
      code: 'payload_invalid',
    })
    expect(h.fake.of('chat.postMessage')).toHaveLength(0)
  })
})

describe('organization mention channel', () => {
  const receipt: SlackReceipt = { channelId: 'C123', ts: '1.2' }
  const mentionInput: SlackOrganizationMention = {
    kind: 'organization-mention',
    orgId: 'org-a',
    deliveryId: 'del-1',
    installationId: 'inst-1',
    generation: 1,
    channelId: 'C123',
    userId: 'user-a',
    text: 'Hello',
    link: { href: `${origin}/items/1`, label: 'Open' },
  }

  async function send(
    input: unknown,
    reader?: (query: Readonly<{ orgId: string; userId: string }>) => Promise<SlackAppUser | null>,
  ) {
    const calls = { post: 0, mention: 0 }
    const order: string[] = []
    const result = await createSlackNotificationChannel({
      slack: {
        postMessage: async () => {
          calls.post += 1
          order.push('post')
          return { status: 'ok' as const, value: receipt }
        },
        mentionOnChannel: async () => {
          calls.mention += 1
          order.push('mention')
          return { status: 'ok' as const, value: receipt }
        },
      } as Pick<Slack, 'postMessage' | 'mentionOnChannel'>,
      allowedAppOrigins: [origin],
      ...(reader
        ? {
            readAppUser: async (query) => {
              order.push('reader')
              return reader(query)
            },
          }
        : {}),
    }).send(input as SlackOrganizationMention)
    return { result, calls, order }
  }

  it('keeps a legacy send on postMessage and does not read a member', async () => {
    const sent = await send(
      {
        orgId: 'org-a',
        deliveryId: 'del-1',
        installationId: 'inst-1',
        generation: 1,
        target: { kind: 'channel', slackChannelId: 'C123' },
        message: { message: { text: 'Hello' }, link: { href: `${origin}/items/1`, label: 'Open' } },
      },
      async () => member,
    )
    expect(sent.result).toEqual({ status: 'sent' })
    expect(sent.calls).toEqual({ post: 1, mention: 0 })
    expect(sent.order).toEqual(['post'])
  })

  it('reads the member before any provider call', async () => {
    const sent = await send(mentionInput, async (input) => {
      expect(input).toEqual({ orgId: 'org-a', userId: 'user-a' })
      return member
    })
    expect(sent.result).toEqual({ status: 'sent' })
    expect(sent.order).toEqual(['reader', 'mention'])
  })

  it.each([
    ['missing reader', mentionInput, undefined],
    ['extra field', { ...mentionInput, slackUserId: 'U1' }, async () => member],
    ['Slack user id', { ...mentionInput, userId: 'U0123456789' }, async () => member],
    ['DM channel', { ...mentionInput, channelId: 'D123' }, async () => member],
    ['reader mismatch', mentionInput, async () => ({ ...member, id: 'other-user' })],
    ['reader absent', mentionInput, async () => null],
  ])('refuses %s without posting', async (_label, input, reader) => {
    const sent = await send(input, reader)
    expect(sent.result.status).toBe('permanent')
    expect(sent.calls).toEqual({ post: 0, mention: 0 })
  })
})
