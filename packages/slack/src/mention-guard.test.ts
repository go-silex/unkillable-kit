import { describe, expect, it } from 'vitest'
import { ACTOR, createHarness, install, T0 } from './test/harness'
import type { SlackAppUser } from './types'

const origin = 'https://app.example.test'
const email = 'member@example.test'
const member: SlackAppUser = { id: ACTOR.userId, email, emailVerified: true, name: 'Ada' }
const delivered = { body: { ok: true, channel: 'C123', ts: '1712345678.012345' } }

function slackUser(id: string, profileEmail = email) {
  return {
    body: {
      ok: true,
      user: {
        id,
        team_id: 'T1',
        deleted: false,
        is_bot: false,
        is_app_user: false,
        profile: { email: profileEmail },
      },
    },
  }
}

async function ready() {
  const h = await createHarness()
  const ref = await install(h)
  return { ...h, ref }
}

function link(h: Awaited<ReturnType<typeof ready>>, slackUserId = 'UOIDC', userId = ACTOR.userId) {
  h.sqlite
    .prepare(
      'INSERT INTO slack_user_links (installation_id, org_id, user_id, team_id, issuer, subject, slack_user_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .run(
      h.ref.installationId,
      ACTOR.orgId,
      userId,
      'T1',
      'https://slack.com',
      slackUserId,
      slackUserId,
      T0,
      T0,
    )
}

function mention(
  h: Awaited<ReturnType<typeof ready>>,
  channelId = 'C123',
  flags: Record<string, boolean> = {},
  loose = false,
) {
  const before = h.fake.calls.length
  const channel = {
    id: channelId,
    is_private: false,
    is_archived: false,
    ...(loose ? {} : { is_channel: true, is_group: false, is_im: false, is_mpim: false }),
    ...flags,
  }
  h.fake.on('conversations.info', { body: { ok: true, channel } })
  return h.slack.mentionOnChannel({
    orgId: h.ref.orgId,
    installationId: h.ref.installationId,
    generation: h.ref.generation,
    channelId,
    userId: member.id,
    readAppUser: async () => {
      if (h.fake.calls.length !== before) throw new Error('reader after a provider call')
      return member
    },
    text: 'A task is waiting',
    link: { href: `${origin}/items/1`, label: 'Open' },
    allowedAppOrigins: [origin],
  })
}

describe('mention guards', () => {
  it('refuses a group DM before any identity call', async () => {
    const h = await ready()
    link(h)
    h.fake.on('chat.postMessage', delivered)
    expect(await mention(h, 'G024BE91L', { is_mpim: true })).toEqual({
      status: 'permanent',
      code: 'destination_invalid',
    })
    expect(h.fake.of('users.info')).toHaveLength(0)
    expect(h.fake.of('chat.postMessage')).toHaveLength(0)
  })

  it('posts to a G-prefixed channel that is not a group DM', async () => {
    const h = await ready()
    link(h)
    h.fake.on('users.info', slackUser('UOIDC'))
    h.fake.on('chat.postMessage', delivered)
    expect((await mention(h, 'G024BE91L')).status).toBe('ok')
    expect(JSON.stringify(h.fake.of('chat.postMessage')[0]?.json)).toContain('<@UOIDC>')
  })

  it('does not emit a channel id as a mention token', async () => {
    const h = await ready()
    link(h, 'C123')
    h.fake.on('users.info', slackUser('C123'))
    h.fake.on('chat.postMessage', delivered)
    expect(await mention(h)).toMatchObject({ status: 'retryable', code: 'invalid_response' })
    expect(h.fake.of('chat.postMessage')).toHaveLength(0)
  })

  it('does not look up again after a fresh hint is rejected', async () => {
    const h = await ready()
    h.fake.on('users.lookupByEmail', slackUser('UMAIL'))
    h.fake.on('users.info', slackUser('UMAIL'))
    h.fake.on('chat.postMessage', delivered)
    expect((await mention(h)).status).toBe('ok')
    h.fake.on('users.info', { body: { ok: false, error: 'user_not_found' } })
    h.fake.on('chat.postMessage', delivered)
    expect((await mention(h)).status).toBe('ok')
    expect(h.fake.of('users.lookupByEmail')).toHaveLength(1)
    expect(h.fake.of('users.info')).toHaveLength(2)
    const posted = h.fake.of('chat.postMessage').at(-1)?.json
    expect(JSON.stringify(posted)).not.toContain('<@')
    expect(JSON.stringify(posted)).toContain('Ada')
  })

  it('refuses a destination whose type flags are missing', async () => {
    const h = await ready()
    link(h)
    expect(await mention(h, 'G024BE91L', {}, true)).toMatchObject({
      status: 'retryable',
      code: 'invalid_response',
    })
    expect(h.fake.of('users.info')).toHaveLength(0)
    expect(h.fake.of('chat.postMessage')).toHaveLength(0)
  })

  it('does not post when users.info returns a channel id for a user candidate', async () => {
    const h = await ready()
    link(h)
    h.fake.on('users.info', slackUser('C123'))
    h.fake.on('chat.postMessage', delivered)
    expect(await mention(h)).toMatchObject({ status: 'retryable', code: 'invalid_response' })
    expect(h.fake.of('chat.postMessage')).toHaveLength(0)
  })

  it('refuses an email hidden by nested percent-encoding', async () => {
    const h = await ready()
    const result = await h.slack.mentionOnChannel({
      orgId: h.ref.orgId,
      installationId: h.ref.installationId,
      generation: h.ref.generation,
      channelId: 'C123',
      userId: member.id,
      readAppUser: async () => member,
      text: 'A task is waiting',
      link: { href: `${origin}/u/member%40example%25252Etest`, label: 'Open' },
      allowedAppOrigins: [origin],
    })
    expect(result).toEqual({ status: 'permanent', code: 'payload_invalid' })
    expect(h.fake.of('chat.postMessage')).toHaveLength(0)
  })

  it('refuses extra fields on the public mention method', async () => {
    const h = await ready()
    let reads = 0
    const result = await h.slack.mentionOnChannel({
      orgId: h.ref.orgId,
      installationId: h.ref.installationId,
      generation: h.ref.generation,
      channelId: 'C123',
      userId: member.id,
      readAppUser: async () => {
        reads += 1
        return member
      },
      text: 'A task is waiting',
      link: { href: `${origin}/items/1`, label: 'Open' },
      allowedAppOrigins: [origin],
      blocks: [{ type: 'section' }],
    } as never)
    expect(result).toEqual({ status: 'permanent', code: 'payload_invalid' })
    expect(reads).toBe(0)
    expect(h.fake.of('chat.postMessage')).toHaveLength(0)
    expect(h.fake.of('users.info')).toHaveLength(0)
    expect(h.fake.of('conversations.info')).toHaveLength(0)
  })

  it('refuses an email hidden beside a literal percent', async () => {
    const h = await ready()
    const href = `${origin}/a/%25/member%40example%25252Etest`
    const result = await h.slack.mentionOnChannel({
      orgId: h.ref.orgId,
      installationId: h.ref.installationId,
      generation: h.ref.generation,
      channelId: 'C123',
      userId: member.id,
      readAppUser: async () => member,
      text: 'A task is waiting',
      link: { href, label: 'Open' },
      allowedAppOrigins: [origin],
    })
    expect(result).toEqual({ status: 'permanent', code: 'payload_invalid' })
    expect(h.fake.of('chat.postMessage')).toHaveLength(0)
  })

  it('posts to the channel proved before a later mutation', async () => {
    const h = await ready()
    link(h)
    const payload = {
      orgId: h.ref.orgId,
      installationId: h.ref.installationId,
      generation: h.ref.generation,
      channelId: 'C123',
      userId: member.id,
      readAppUser: async () => member,
      text: 'A task is waiting',
      link: { href: `${origin}/items/1`, label: 'Open' },
      allowedAppOrigins: [origin],
    }
    h.fake.on('conversations.info', {
      body: {
        ok: true,
        channel: {
          id: 'C123',
          is_private: false,
          is_archived: false,
          is_channel: true,
          is_group: false,
          is_im: false,
          is_mpim: false,
        },
      },
    })
    h.fake.on('users.info', () => {
      payload.channelId = 'G024BE91L'
      payload.text = `reach ${email}`
      return slackUser('UOIDC')
    })
    h.fake.on('chat.postMessage', delivered)
    expect((await h.slack.mentionOnChannel(payload)).status).toBe('ok')
    const posted = h.fake.of('chat.postMessage')[0]?.json as { channel?: string; text?: string }
    expect(posted.channel).toBe('C123')
    expect(JSON.stringify(posted)).not.toContain(email)
    expect(JSON.stringify(posted)).not.toContain('G024BE91L')
  })
  it('mentions the member checked before a later id swap', async () => {
    const h = await ready()
    link(h)
    link(h, 'UOTHER', 'user-b')
    const body = { id: member.id, email, emailVerified: true, name: 'Ada' }
    const payload = {
      orgId: h.ref.orgId,
      installationId: h.ref.installationId,
      generation: h.ref.generation,
      channelId: 'C123',
      userId: member.id,
      readAppUser: async () => body,
      text: 'A task is waiting',
      link: { href: `${origin}/items/1`, label: 'Open' },
      allowedAppOrigins: [origin],
    }
    h.fake.on('conversations.info', () => {
      body.id = 'user-b'
      return {
        body: {
          ok: true,
          channel: {
            id: 'C123',
            is_private: false,
            is_archived: false,
            is_channel: true,
            is_group: false,
            is_im: false,
            is_mpim: false,
          },
        },
      }
    })
    h.fake.on('users.info', (call) => slackUser(String(call.form?.user)))
    h.fake.on('chat.postMessage', delivered)
    expect((await h.slack.mentionOnChannel(payload)).status).toBe('ok')
    const posted = JSON.stringify(h.fake.of('chat.postMessage')[0]?.json)
    expect(posted).toContain('<@UOIDC>')
    expect(posted).not.toContain('<@UOTHER>')
  })
})
