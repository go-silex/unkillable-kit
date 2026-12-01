import { describe, expect, it } from 'vitest'
import { ACTOR, createHarness, dumpSlackTables, type Harness, install, T0 } from './test/harness'

const EMAIL = 'member@example.test'
const user = { id: ACTOR.userId, email: EMAIL, emailVerified: true } as const
const linked = (slackUserId: string, source: 'email' | 'oidc' = 'email') => ({
  status: 'ok',
  value: { kind: 'linked', slackUserId, source },
})
const unmapped = (reason: string) => ({ status: 'ok', value: { kind: 'unmapped', reason } })
const absent = { body: { ok: false, error: 'users_not_found' } }
const userFound = (overrides: Record<string, unknown> = {}) => ({
  body: {
    ok: true,
    user: {
      id: 'U1',
      team_id: 'T1',
      deleted: false,
      is_bot: false,
      is_app_user: false,
      profile: { email: EMAIL },
      ...overrides,
    },
  },
})

async function setup() {
  const h = await createHarness()
  const ref = await install(h)
  return { ...h, ref, input: { ...ref, user } }
}

const hint = (h: Harness) => h.sqlite.prepare('SELECT * FROM slack_email_matches').get()

async function withHint() {
  const h = await setup()
  h.fake.on('users.lookupByEmail', userFound())
  expect(await h.slack.resolveUser(h.input)).toEqual(linked('U1'))
  return h
}

describe('resolveUser', () => {
  it('prefers the explicit OIDC link over verified email', async () => {
    const h = await setup()
    h.sqlite
      .prepare(
        "INSERT INTO slack_user_links (installation_id, org_id, user_id, team_id, issuer, subject, slack_user_id, created_at, updated_at) VALUES (?, ?, ?, 'T1', 'https://slack.com', 'UOIDC', 'UOIDC', ?, ?)",
      )
      .run(h.ref.installationId, ACTOR.orgId, ACTOR.userId, T0, T0)
    expect(await h.slack.resolveUser(h.input)).toEqual(linked('UOIDC', 'oidc'))
    expect(h.fake.calls.map((call) => call.method)).toEqual(['oauth.v2.access'])
  })

  it.each([
    [{ email: null }, 'email_absent'],
    [{ email: ' \t\n' }, 'email_absent'],
    [{ emailVerified: false }, 'email_unverified'],
  ] as const)(
    'does not contact Slack for unavailable verified email %#',
    async (override, reason) => {
      const h = await setup()
      expect(await h.slack.resolveUser({ ...h.ref, user: { ...user, ...override } })).toEqual(
        unmapped(reason),
      )
      expect(h.fake.calls.map((call) => call.method)).toEqual(['oauth.v2.access'])
      expect(hint(h)).toBeUndefined()
    },
  )

  it('does not look up a verified email longer than 320 characters', async () => {
    const h = await setup()
    expect(
      await h.slack.resolveUser({ ...h.ref, user: { ...user, email: 'x'.repeat(321) } }),
    ).toEqual({ status: 'permanent', code: 'destination_invalid' })
    expect(h.fake.of('users.lookupByEmail')).toHaveLength(0)
    expect(h.fake.of('users.info')).toHaveLength(0)
  })

  it('prefers the OIDC link when the App email exceeds the lookup cap', async () => {
    const h = await setup()
    h.sqlite
      .prepare(
        "INSERT INTO slack_user_links (installation_id, org_id, user_id, team_id, issuer, subject, slack_user_id, created_at, updated_at) VALUES (?, ?, ?, 'T1', 'https://slack.com', 'UOIDC', 'UOIDC', ?, ?)",
      )
      .run(h.ref.installationId, ACTOR.orgId, ACTOR.userId, T0, T0)
    expect(
      await h.slack.resolveUser({
        ...h.ref,
        user: { ...user, email: 'x'.repeat(321), emailVerified: false },
      }),
    ).toEqual(linked('UOIDC', 'oidc'))
    expect(h.fake.of('users.lookupByEmail')).toHaveLength(0)
    expect(h.fake.of('users.info')).toHaveLength(0)
  })

  it('looks up normalized verified email and stores only a scoped fingerprint', async () => {
    const h = await setup()
    const raw = '  MEMBER@Example.Test  '
    h.fake.on('users.lookupByEmail', userFound({ profile: { email: ' Member@Example.Test ' } }))
    expect(await h.slack.resolveUser({ ...h.ref, user: { ...user, email: raw } })).toEqual(
      linked('U1'),
    )
    expect(h.fake.of('users.lookupByEmail').map((call) => call.form)).toEqual([{ email: EMAIL }])
    expect(hint(h)).toEqual({
      installation_id: h.ref.installationId,
      org_id: ACTOR.orgId,
      user_id: user.id,
      generation: 1,
      email_fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
      slack_user_id: 'U1',
      resolved_at: T0,
    })
    expect(dumpSlackTables(h.sqlite).toLowerCase()).not.toContain(EMAIL)
  })

  it.each([
    ['no match', absent, 'user_not_found'],
    ['deleted user', userFound({ deleted: true }), 'slack_user_inactive'],
    ['bot', userFound({ is_bot: true }), 'user_not_found'],
    ['app user', userFound({ is_app_user: true }), 'user_not_found'],
    ['other workspace', userFound({ team_id: 'T2' }), 'user_not_found'],
    ['different email', userFound({ profile: { email: 'other@example.test' } }), 'user_not_found'],
  ] as const)('does not store a hint for %s', async (_label, answer, reason) => {
    const h = await setup()
    h.fake.on('users.lookupByEmail', answer)
    expect(await h.slack.resolveUser(h.input)).toEqual(unmapped(reason))
    expect(hint(h)).toBeUndefined()
  })
})

describe('email hint revalidation', () => {
  it('revalidates a hint just inside the TTL without looking up again or refreshing its age', async () => {
    const h = await withHint()
    const original = hint(h)
    h.clock.now = T0 + 299_999
    h.fake.on('users.info', userFound())
    expect(await h.slack.resolveUser(h.input)).toEqual(linked('U1'))
    expect(h.fake.of('users.info').map((call) => call.form)).toEqual([{ user: 'U1' }])
    expect(h.fake.of('users.lookupByEmail')).toHaveLength(1)
    expect(hint(h)).toEqual(original)
  })

  it.each([300_000, 300_001, -1])(
    'discards a hint at age %i ms before doing one fresh lookup',
    async (age) => {
      const h = await withHint()
      h.clock.now = T0 + age
      h.fake.on('users.lookupByEmail', absent)
      expect(await h.slack.resolveUser(h.input)).toEqual(unmapped('user_not_found'))
      expect(h.fake.of('users.info')).toHaveLength(0)
      expect(h.fake.of('users.lookupByEmail')).toHaveLength(2)
      expect(hint(h)).toBeUndefined()
    },
  )

  it('discards a hint when the verified App email changes', async () => {
    const h = await withHint()
    h.clock.now = T0 + 1
    const email = 'renamed@example.test'
    h.fake.on('users.lookupByEmail', absent)
    expect(await h.slack.resolveUser({ ...h.ref, user: { ...user, email } })).toEqual(
      unmapped('user_not_found'),
    )
    expect(h.fake.of('users.info')).toHaveLength(0)
    expect(h.fake.of('users.lookupByEmail').map((call) => call.form)).toEqual([
      { email: EMAIL },
      { email },
    ])
    expect(hint(h)).toBeUndefined()
  })

  it('discards an existing hint without Slack calls when the email loses verification', async () => {
    const h = await withHint()
    expect(
      await h.slack.resolveUser({ ...h.ref, user: { ...user, emailVerified: false } }),
    ).toEqual(unmapped('email_unverified'))
    expect(h.fake.calls.map((call) => call.method)).toEqual([
      'oauth.v2.access',
      'users.lookupByEmail',
    ])
    expect(hint(h)).toBeUndefined()
  })

  it.each([
    ['a different ID', userFound({ id: 'U2' })],
    ['a different workspace', userFound({ team_id: 'T2' })],
    [
      'a changed address for the hinted User',
      userFound({ profile: { email: 'moved@example.test' } }),
    ],
    ['an absent hinted User', { body: { ok: false, error: 'user_not_found' } }],
  ] as const)('does one fresh lookup after users.info shows %s', async (_label, answer) => {
    const h = await withHint()
    h.clock.now = T0 + 100
    h.fake.on('users.info', answer)
    h.fake.on('users.lookupByEmail', userFound({ id: 'U2' }))
    expect(await h.slack.resolveUser(h.input)).toEqual(linked('U2'))
    expect(h.fake.calls.map((call) => call.method)).toEqual([
      'oauth.v2.access',
      'users.lookupByEmail',
      'users.info',
      'users.lookupByEmail',
    ])
    expect(h.fake.of('users.info')[0]?.form).toEqual({ user: 'U1' })
    expect(hint(h)).toMatchObject({ slack_user_id: 'U2', resolved_at: T0 + 100 })
  })

  it.each([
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
  ] as const)(
    'keeps the existing hint and refuses fallback or sending on %s from users.info',
    async (_label, answer, expected) => {
      const h = await withHint()
      const original = hint(h)
      h.clock.now = T0 + 100
      h.fake.on('users.info', answer).on('users.info', answer)
      expect(await h.slack.resolveUser(h.input)).toEqual(expected)
      expect(
        await h.slack.postMessage({
          ...h.ref,
          address: { kind: 'user', user },
          message: { text: 'Hello' },
        }),
      ).toEqual(expected)
      expect(h.fake.calls.map((call) => call.method)).toEqual([
        'oauth.v2.access',
        'users.lookupByEmail',
        'users.info',
        'users.info',
      ])
      expect(hint(h)).toEqual(original)
    },
  )
})

const delivered = { body: { ok: true, channel: 'C123', ts: '1712345678.012345' } }

function mention(h: Awaited<ReturnType<typeof setup>>) {
  return {
    ...h.ref,
    address: { kind: 'channel' as const, slackChannelId: 'C123', mention: { user, name: 'Ada' } },
    message: { text: 'Hello' },
  }
}

describe('mention hint absence', () => {
  it.each([
    ['deleted and omits profile', { deleted: true, profile: undefined }],
    ['omits the profile email', { profile: {} }],
  ])('posts the name when a fresh hint %s', async (_label, overrides) => {
    const h = await withHint()
    h.fake.on('users.info', userFound(overrides))
    h.fake.on('users.lookupByEmail', { status: 429, headers: { 'Retry-After': '7' } })
    h.fake.on('chat.postMessage', delivered)
    expect(await h.slack.postMessage(mention(h))).toMatchObject({ status: 'ok' })
    expect(h.fake.of('users.lookupByEmail')).toHaveLength(1)
    expect(h.fake.of('chat.postMessage').at(-1)?.json).toMatchObject({ text: 'Ada Hello' })
  })

  it('does not mention a link replaced during users.info', async () => {
    const h = await setup()
    h.sqlite
      .prepare(
        'INSERT INTO slack_user_links (installation_id, org_id, user_id, team_id, issuer, subject, slack_user_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        h.ref.installationId,
        ACTOR.orgId,
        ACTOR.userId,
        'T1',
        'https://slack.com',
        'UOIDC',
        'UOIDC',
        T0,
        T0,
      )
    h.fake.on('users.info', () => {
      h.sqlite
        .prepare('UPDATE slack_user_links SET subject = ?, slack_user_id = ? WHERE user_id = ?')
        .run('UNEW', 'UNEW', ACTOR.userId)
      return userFound({ id: 'UOIDC' })
    })
    h.fake.on('chat.postMessage', delivered)
    expect(await h.slack.postMessage(mention(h))).toMatchObject({ status: 'ok' })
    const posted = JSON.stringify(h.fake.of('chat.postMessage')[0]?.json)
    expect(posted).not.toContain('<@U')
    expect(posted).toContain('Ada')
  })
})
