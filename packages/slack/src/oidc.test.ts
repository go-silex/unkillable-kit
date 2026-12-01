import type { JWTPayload } from 'jose'
import { describe, expect, it } from 'vitest'
import { createSlack } from './slack'
import {
  ACTOR,
  CLIENT_ID,
  createHarness,
  dumpSlackTables,
  flowParams,
  GENERATED,
  type Harness,
  install,
  LINK_REDIRECT,
  oidcSigner,
  T0,
} from './test/harness'
import type { SlackInstallationRef } from './types'

const tokenMethod = 'openid.connect.token'
const issuer = 'https://slack.com'
const teamClaim = 'https://slack.com/team_id'
const flowInvalid = { status: 'permanent', code: 'flow_invalid' }
const installationUnavailable = { status: 'permanent', code: 'installation_unavailable' }
const epoch = T0 / 1000

async function begin(h: Harness) {
  const result = await h.slack.beginAuthorization({ actor: ACTOR, purpose: 'user_link' })
  if (result.status !== 'ok') throw new Error(result.code)
  const { url, state, nonce } = flowParams(result.value.authorizationUrl)
  if (!nonce) throw new Error('Missing User-link nonce')
  return { url, state, nonce, expiresAt: result.value.expiresAt }
}

function complete(h: Harness, state: string, actor = ACTOR) {
  return h.slack.completeAuthorization({
    actor,
    purpose: 'user_link',
    callback: { state, code: 'link-code' },
  })
}

function claims(nonce: string): JWTPayload {
  return {
    iss: issuer,
    aud: CLIENT_ID,
    sub: 'U123',
    nonce,
    [teamClaim]: 'T1',
    iat: epoch,
    exp: epoch + 900,
  }
}

function answerToken(h: Harness, id_token: string) {
  const access_token = crypto.randomUUID()
  h.fake.on(tokenMethod, { body: { ok: true, id_token, access_token } })
  return access_token
}

function links(h: Harness) {
  return h.sqlite.prepare('SELECT * FROM slack_user_links').all()
}

function expectNoLink(h: Harness) {
  expect(links(h)).toEqual([])
  expect(h.audit.some((event) => event.action === 'slack.user_linked')).toBe(false)
}

async function link(h: Harness, sign: (payload: JWTPayload) => Promise<string>, sub: string) {
  const { state, nonce } = await begin(h)
  answerToken(h, await sign({ ...claims(nonce), sub }))
  const result = await complete(h, state)
  expect(result).toMatchObject({ status: 'ok', value: { linkedSlackUserId: sub } })
}

function addEmailHint(h: Harness, ref: SlackInstallationRef, userId = ACTOR.userId) {
  h.sqlite
    .prepare(
      'INSERT INTO slack_email_matches (installation_id, org_id, user_id, generation, email_fingerprint, slack_user_id, resolved_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    .run(ref.installationId, ref.orgId, userId, ref.generation, 'a'.repeat(64), 'UEMAIL', T0)
}

function emailHintUsers(h: Harness) {
  return h.sqlite.prepare('SELECT user_id FROM slack_email_matches ORDER BY user_id').all()
}

function linkAudit(h: Harness, ref: SlackInstallationRef, action: string) {
  expect(h.audit.at(-1)).toMatchObject({
    action,
    orgId: ref.orgId,
    installationId: ref.installationId,
    actorUserId: ACTOR.userId,
    subjectUserId: ACTOR.userId,
  })
}

describe('Slack User authorization', () => {
  it('uses the fixed OIDC URL and exactly the openid scope for the active installation', async () => {
    const h = await createHarness()
    await install(h)
    const { url, state, nonce, expiresAt } = await begin(h)
    expect(url.origin + url.pathname).toBe('https://slack.com/openid/connect/authorize')
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: 'code',
      scope: 'openid',
      client_id: CLIENT_ID,
      redirect_uri: LINK_REDIRECT,
      team: 'T1',
      state,
      nonce,
    })
    expect(state).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(nonce).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(nonce).not.toBe(state)
    expect(expiresAt).toBe(T0 + 600_000)
    const stored = dumpSlackTables(h.sqlite)
    expect(stored).not.toContain(state)
    expect(stored).not.toContain(nonce)
  })

  it('cannot begin without an active installation', async () => {
    const h = await createHarness()
    expect(await h.slack.beginAuthorization({ actor: ACTOR, purpose: 'user_link' })).toEqual(
      installationUnavailable,
    )
    expect(await h.slack.installation(ACTOR.orgId)).toBeNull()
    expect(h.fake.of(tokenMethod)).toEqual([])
  })

  it('links the verified subject only once, without persisting or returning OIDC tokens or email', async () => {
    const h = await createHarness()
    const view = await install(h)
    const { state, nonce } = await begin(h)
    const { sign } = await oidcSigner(h.fake)
    const email = 'oidc-user@example.test'
    const idToken = await sign({ ...claims(nonce), email })
    const accessToken = answerToken(h, idToken)
    const callbacks = await Promise.all([complete(h, state), complete(h, state)])
    expect(callbacks).toEqual(
      expect.arrayContaining([
        { status: 'ok', value: { installation: view, linkedSlackUserId: 'U123' } },
        flowInvalid,
      ]),
    )
    expect(links(h)).toEqual([
      {
        installation_id: view.installationId,
        org_id: ACTOR.orgId,
        user_id: ACTOR.userId,
        team_id: 'T1',
        issuer,
        subject: 'U123',
        slack_user_id: 'U123',
        created_at: T0,
        updated_at: T0,
      },
    ])
    linkAudit(h, view, 'slack.user_linked')
    const persistedAndAudited = `${dumpSlackTables(h.sqlite)}\n${JSON.stringify(h.audit)}`
    for (const value of [email, idToken, accessToken, GENERATED.clientCredential]) {
      expect(persistedAndAudited).not.toContain(value)
    }
    expect(h.fake.of(tokenMethod)).toEqual([
      expect.objectContaining({
        form: { grant_type: 'authorization_code', code: 'link-code', redirect_uri: LINK_REDIRECT },
        authorization: `Basic ${btoa(`${CLIENT_ID}:${GENERATED.clientCredential}`)}`,
        redirect: 'error',
      }),
    ])
    expect(h.fake.jwksRequests).toEqual(['error'])
    expect(await h.slack.installation('org-b')).toBeNull()
    expect(await complete(h, state)).toEqual(flowInvalid)
    expect(h.audit.map((event) => event.action)).toEqual(['slack.connected', 'slack.user_linked'])
  })

  it.each([
    ['expired', ACTOR, T0 + 600_000, 0],
    ['from another session', { ...ACTOR, sessionId: 'session-b' }, T0, 1],
    ['from another User', { ...ACTOR, userId: 'user-b' }, T0, 1],
    ['from another Organization', { ...ACTOR, orgId: 'org-b' }, T0, 1],
  ])('refuses state %s before the token exchange', async (_label, actor, now, kept) => {
    const h = await createHarness()
    await install(h)
    const { state } = await begin(h)
    h.clock.now = now
    expect(await complete(h, state, actor)).toEqual(flowInvalid)
    expect(h.fake.of(tokenMethod)).toEqual([])
    expectNoLink(h)
    // Only its owner consumes a state; a foreign presentation leaves it pending.
    const pending = h.sqlite
      .prepare("SELECT COUNT(*) AS n FROM slack_oauth_transactions WHERE purpose = 'user_link'")
      .get() as { n: number }
    expect(pending.n).toBe(kept)
  })

  it.each([
    [
      'disconnect started',
      "UPDATE slack_installations SET status = 'disconnecting', status_reason = 'revocation_requested'",
    ],
    ['generation changed', 'UPDATE slack_installations SET generation = 2'],
  ])('refuses to link after the installation has changed: %s', async (_label, change) => {
    const h = await createHarness()
    await install(h)
    const { state, nonce } = await begin(h)
    const { sign } = await oidcSigner(h.fake)
    h.sqlite.prepare(change).run()
    answerToken(h, await sign(claims(nonce)))
    expect(await complete(h, state)).toEqual(installationUnavailable)
    expectNoLink(h)
  })

  it.each([
    ['before callback', flowInvalid, 0],
    ['during token exchange', installationUnavailable, 1],
  ] as const)(
    'cannot link after a confirmed disconnection %s',
    async (_label, expected, exchanges) => {
      const h = await createHarness()
      const view = await install(h)
      const { state, nonce } = await begin(h)
      const { sign } = await oidcSigner(h.fake)
      answerToken(h, await sign(claims(nonce)))
      h.fake.on('auth.revoke', { body: { ok: true, revoked: true } })
      const disconnect = async () => {
        expect(await h.slack.disconnect({ ...view, actorUserId: ACTOR.userId })).toEqual({
          status: 'ok',
          value: { disconnected: true },
        })
      }
      if (exchanges === 0) await disconnect()
      const slack = createSlack({
        ...h.options,
        fetch: async (url, init) => {
          if (String(url) === 'https://slack.com/api/openid.connect.token') await disconnect()
          return h.fake.fetch(url, init)
        },
      })
      expect(await complete({ ...h, slack }, state)).toEqual(expected)
      expect(h.fake.of(tokenMethod)).toHaveLength(exchanges)
      expect(await slack.installation(view.orgId)).toBeNull()
      expectNoLink(h)
    },
  )
})

describe('Slack User link lifecycle', () => {
  it('replaces this User’s link and clears only this User’s email hint', async () => {
    const h = await createHarness()
    const view = await install(h)
    const { sign } = await oidcSigner(h.fake)
    await link(h, sign, 'U123')
    addEmailHint(h, view)
    addEmailHint(h, view, 'user-b')
    h.clock.now += 1_000
    await link(h, sign, 'U456')
    expect(links(h)).toEqual([
      expect.objectContaining({
        user_id: ACTOR.userId,
        subject: 'U456',
        slack_user_id: 'U456',
        created_at: T0,
        updated_at: T0 + 1_000,
      }),
    ])
    expect(emailHintUsers(h)).toEqual([{ user_id: 'user-b' }])
  })

  it('unlinks only with the current reference and audits only a removed explicit link', async () => {
    const h = await createHarness()
    const view = await install(h)
    const { sign } = await oidcSigner(h.fake)
    await link(h, sign, 'U123')
    addEmailHint(h, view)
    const input = { ...view, userId: ACTOR.userId }
    expect(await h.slack.unlinkUser({ ...input, generation: 2 })).toEqual(installationUnavailable)
    expect(await h.slack.unlinkUser({ ...input, orgId: 'org-b' })).toEqual(installationUnavailable)
    expect(links(h)).toEqual([expect.objectContaining({ slack_user_id: 'U123' })])
    expect(emailHintUsers(h)).toEqual([{ user_id: ACTOR.userId }])
    const unlinked = { status: 'ok', value: { unlinked: true } }
    expect(await h.slack.unlinkUser(input)).toEqual(unlinked)
    expect(links(h)).toEqual([])
    expect(emailHintUsers(h)).toEqual([])
    linkAudit(h, view, 'slack.user_unlinked')
    addEmailHint(h, view)
    expect(await h.slack.unlinkUser(input)).toEqual(unlinked)
    expect(emailHintUsers(h)).toEqual([])
    expect(await h.slack.unlinkUser(input)).toEqual(unlinked)
    expect(h.audit.map((event) => event.action)).toEqual([
      'slack.connected',
      'slack.user_linked',
      'slack.user_unlinked',
    ])
    expect(h.fake.of('auth.revoke')).toEqual([])
  })
})
