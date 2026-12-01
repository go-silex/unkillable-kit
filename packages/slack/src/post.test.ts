import { describe, expect, it } from 'vitest'
import { ACTOR, createHarness, GENERATED, install, T0 } from './test/harness'

const address = { kind: 'channel', slackChannelId: 'C123' } as const
const message = { text: 'Release notes', blocks: [{ type: 'divider' }] } as const
const userAddress = {
  kind: 'user',
  user: { id: ACTOR.userId, email: 'member@example.test', emailVerified: true },
} as const

async function setup() {
  const h = await createHarness()
  const ref = await install(h)
  return { ...h, ref, input: { ...ref, address, message } }
}

const delivered = (channel: string) => ({ body: { ok: true, channel, ts: '1712345678.012345' } })

function slackUser(id: string, email: string) {
  return {
    body: {
      ok: true,
      user: {
        id,
        team_id: 'T1',
        deleted: false,
        is_bot: false,
        is_app_user: false,
        profile: { email },
      },
    },
  }
}

describe('postMessage', () => {
  it('sends channel posts as JSON with the installation bot and returns the receipt', async () => {
    const h = await setup()
    h.fake.on('chat.postMessage', delivered('C123'))
    expect(await h.slack.postMessage(h.input)).toEqual({
      status: 'ok',
      value: { channelId: 'C123', ts: '1712345678.012345' },
    })
    expect(h.fake.of('chat.postMessage')).toEqual([
      {
        method: 'chat.postMessage',
        form: null,
        json: {
          channel: 'C123',
          text: 'Release notes',
          blocks: [{ type: 'divider' }],
          parse: 'none',
          unfurl_links: false,
          unfurl_media: false,
        },
        authorization: `Bearer ${GENERATED.botCredential}`,
        redirect: 'error',
      },
    ])
  })

  it.each([
    [{ address: { kind: 'channel', slackChannelId: '#general' } }, 'destination_invalid'],
    [{ message: { text: '' } }, 'payload_invalid'],
    [{ generation: 2 }, 'installation_unavailable'],
    [{ orgId: 'org-other' }, 'installation_unavailable'],
    [
      { address: { kind: 'user', user: { ...userAddress.user, slackUserId: 'U1' } } },
      'destination_invalid',
    ],
  ] as const)('rejects invalid input %# before calling Slack', async (override, code) => {
    const h = await setup()
    expect(await h.slack.postMessage({ ...h.input, ...override })).toEqual({
      status: 'permanent',
      code,
    })
    expect(h.fake.calls.map((call) => call.method)).toEqual(['oauth.v2.access'])
  })

  it.each([
    [
      'missing receipt timestamp',
      { body: { ok: true, channel: 'C123' } },
      { status: 'retryable', code: 'invalid_response' },
    ],
    [
      'malformed receipt channel',
      { body: { ok: true, channel: GENERATED.botCredential, ts: '1712345678.012345' } },
      { status: 'retryable', code: 'invalid_response' },
    ],
    [
      'malformed receipt timestamp',
      { body: { ok: true, channel: 'C123', ts: 'not-a-timestamp' } },
      { status: 'retryable', code: 'invalid_response' },
    ],
    [
      'rate limit',
      { status: 429, headers: { 'Retry-After': '7' } },
      {
        status: 'retryable',
        code: 'rate_limited',
        providerCode: 'ratelimited',
        retryAfterSeconds: 7,
      },
    ],
    ['network failure', 'network', { status: 'retryable', code: 'network_error' }],
    [
      'HTTP 200 destination refusal',
      { body: { ok: false, error: 'channel_not_found' } },
      { status: 'permanent', code: 'destination_invalid', providerCode: 'channel_not_found' },
    ],
  ] as const)(
    'returns %s without resending or disabling the installation',
    async (_label, answer, expected) => {
      const h = await setup()
      h.fake.on('chat.postMessage', answer)
      expect(await h.slack.postMessage(h.input)).toEqual(expected)
      expect(h.fake.of('chat.postMessage')).toHaveLength(1)
      expect(await h.slack.installation(ACTOR.orgId)).toEqual(h.ref)
    },
  )

  it('opens the OIDC-linked User’s DM when the emails differ, without users.info or an email lookup', async () => {
    const h = await setup()
    h.sqlite
      .prepare(
        "INSERT INTO slack_user_links (installation_id, org_id, user_id, team_id, issuer, subject, slack_user_id, created_at, updated_at) VALUES (?, ?, ?, 'T1', 'https://slack.com', 'UOIDC', 'UOIDC', ?, ?)",
      )
      .run(h.ref.installationId, ACTOR.orgId, ACTOR.userId, T0, T0)
    const linked = {
      ...userAddress,
      user: { ...userAddress.user, email: 'other@example.test' },
    }
    h.fake.on('conversations.open', { body: { ok: true, channel: { id: 'D987' } } })
    h.fake.on('chat.postMessage', delivered('D987'))
    expect(
      await h.slack.postMessage({ ...h.input, address: linked, message: { text: 'Hello' } }),
    ).toEqual({ status: 'ok', value: { channelId: 'D987', ts: '1712345678.012345' } })
    expect(h.fake.calls.map((call) => call.method)).toEqual([
      'oauth.v2.access',
      'conversations.open',
      'chat.postMessage',
    ])
    expect(h.fake.of('users.info')).toHaveLength(0)
    expect(h.fake.of('users.lookupByEmail')).toHaveLength(0)
    expect(h.fake.of('conversations.open')[0]?.form).toEqual({ users: 'UOIDC' })
    expect(h.fake.of('chat.postMessage')[0]?.json).toEqual({
      channel: 'D987',
      text: 'Hello',
      parse: 'none',
      unfurl_links: false,
      unfurl_media: false,
    })

    h.fake.on('conversations.open', { body: { ok: false, error: 'user_not_found' } })
    expect(await h.slack.postMessage({ ...h.input, address: linked })).toEqual({
      status: 'permanent',
      code: 'destination_invalid',
      providerCode: 'user_not_found',
    })
    expect(h.fake.calls.map((call) => call.method)).toEqual([
      'oauth.v2.access',
      'conversations.open',
      'chat.postMessage',
      'conversations.open',
    ])
    expect(h.fake.of('users.info')).toHaveLength(0)
    expect(h.fake.of('users.lookupByEmail')).toHaveLength(0)
  })

  it('opens the linked DM when the App email exceeds the lookup cap', async () => {
    const h = await setup()
    h.sqlite
      .prepare(
        "INSERT INTO slack_user_links (installation_id, org_id, user_id, team_id, issuer, subject, slack_user_id, created_at, updated_at) VALUES (?, ?, ?, 'T1', 'https://slack.com', 'UOIDC', 'UOIDC', ?, ?)",
      )
      .run(h.ref.installationId, ACTOR.orgId, ACTOR.userId, T0, T0)
    h.fake.on('conversations.open', { body: { ok: true, channel: { id: 'D987' } } })
    h.fake.on('chat.postMessage', delivered('D987'))
    const address = {
      kind: 'user' as const,
      user: { id: ACTOR.userId, email: 'x'.repeat(321), emailVerified: false },
    }
    expect(await h.slack.postMessage({ ...h.input, address, message: { text: 'Hello' } })).toEqual({
      status: 'ok',
      value: { channelId: 'D987', ts: '1712345678.012345' },
    })
    expect(h.fake.of('users.info')).toHaveLength(0)
    expect(h.fake.of('users.lookupByEmail')).toHaveLength(0)
    expect(h.fake.of('conversations.open')[0]?.form).toEqual({ users: 'UOIDC' })
  })

  it('refuses an unlinked email over the lookup cap without a provider call', async () => {
    const h = await setup()
    const address = {
      kind: 'user' as const,
      user: { id: ACTOR.userId, email: 'x'.repeat(321), emailVerified: true },
    }
    expect(await h.slack.postMessage({ ...h.input, address, message: { text: 'Hello' } })).toEqual({
      status: 'permanent',
      code: 'destination_invalid',
    })
    expect(h.fake.of('users.lookupByEmail')).toHaveLength(0)
    expect(h.fake.of('users.info')).toHaveLength(0)
    expect(h.fake.of('conversations.open')).toHaveLength(0)
    expect(h.fake.of('chat.postMessage')).toHaveLength(0)
  })

  it('makes no further Slack call once a disconnect commits during the attempt', async () => {
    const h = await setup()
    h.sqlite
      .prepare(
        "INSERT INTO slack_user_links (installation_id, org_id, user_id, team_id, issuer, subject, slack_user_id, created_at, updated_at) VALUES (?, ?, ?, 'T1', 'https://slack.com', 'UOIDC', 'UOIDC', ?, ?)",
      )
      .run(h.ref.installationId, ACTOR.orgId, ACTOR.userId, T0, T0)
    h.fake.on('conversations.open', () => {
      h.sqlite
        .prepare(
          "UPDATE slack_installations SET status = 'disconnecting', status_reason = 'revocation_requested'",
        )
        .run()
      return { body: { ok: true, channel: { id: 'D987' } } }
    })
    expect(await h.slack.postMessage({ ...h.input, address: userAddress })).toEqual({
      status: 'permanent',
      code: 'installation_unavailable',
    })
    expect(h.fake.of('chat.postMessage')).toHaveLength(0)
  })

  it('refuses to open a DM if the current User is unmapped', async () => {
    const h = await setup()
    h.fake.on('users.lookupByEmail', { body: { ok: false, error: 'users_not_found' } })
    expect(await h.slack.postMessage({ ...h.input, address: userAddress })).toEqual({
      status: 'permanent',
      code: 'identity_unavailable',
    })
    expect(h.fake.calls.map((call) => call.method)).toEqual([
      'oauth.v2.access',
      'users.lookupByEmail',
    ])
  })

  it('revalidates the preflight hint and sends only to the current Slack identity after an email moves', async () => {
    const h = await setup()
    const { user } = userAddress
    h.fake.on('users.lookupByEmail', slackUser('US1', user.email))
    expect(await h.slack.resolveUser({ ...h.ref, user })).toEqual({
      status: 'ok',
      value: { kind: 'linked', slackUserId: 'US1', source: 'email' },
    })
    h.clock.now = T0 + 500
    h.fake.on('users.info', slackUser('US1', 'new-owner@example.test'))
    h.fake.on('users.lookupByEmail', slackUser('US2', user.email))
    h.fake.on('conversations.open', (call) => ({
      body: { ok: true, channel: { id: call.form?.users === 'US1' ? 'D111' : 'D222' } },
    }))
    h.fake.on('chat.postMessage', (call) => {
      const { json } = call
      return delivered(
        json && typeof json === 'object' && 'channel' in json && json.channel === 'D111'
          ? 'D111'
          : 'D222',
      )
    })
    expect(await h.slack.postMessage({ ...h.input, address: userAddress })).toEqual({
      status: 'ok',
      value: { channelId: 'D222', ts: '1712345678.012345' },
    })
    expect(h.fake.calls.map((call) => call.method)).toEqual([
      'oauth.v2.access',
      'users.lookupByEmail',
      'users.info',
      'users.lookupByEmail',
      'conversations.open',
      'chat.postMessage',
    ])
    expect(h.fake.of('users.info')[0]?.form).toEqual({ user: 'US1' })
    expect(h.fake.of('conversations.open')[0]?.form).toEqual({ users: 'US2' })
    expect(h.fake.of('chat.postMessage')[0]?.json).toMatchObject({ channel: 'D222' })
  })

  it('drops the email hint on DM identity refusal without a second POST or lookup', async () => {
    const h = await setup()
    h.fake.on('users.lookupByEmail', slackUser('US1', userAddress.user.email))
    h.fake.on('conversations.open', { body: { ok: true, channel: { id: 'D111' } } })
    h.fake.on('chat.postMessage', { body: { ok: false, error: 'user_not_found' } })
    expect(await h.slack.postMessage({ ...h.input, address: userAddress })).toEqual({
      status: 'permanent',
      code: 'destination_invalid',
      providerCode: 'user_not_found',
    })
    expect(h.fake.calls.map((call) => call.method)).toEqual([
      'oauth.v2.access',
      'users.lookupByEmail',
      'conversations.open',
      'chat.postMessage',
    ])
    expect(h.sqlite.prepare('SELECT * FROM slack_email_matches').all()).toEqual([])
  })
})
