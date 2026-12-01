import { describe, expect, it } from 'vitest'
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
    h.sqlite
      .prepare(
        "INSERT INTO slack_user_links (installation_id, org_id, user_id, team_id, issuer, subject, slack_user_id, created_at, updated_at) VALUES (?, ?, ?, 'T1', 'https://slack.com', 'UOIDC', 'UOIDC', ?, ?)",
      )
      .run(h.ref.installationId, ACTOR.orgId, ACTOR.userId, T0, T0)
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
})
