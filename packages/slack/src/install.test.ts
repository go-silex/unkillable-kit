import { describe, expect, it } from 'vitest'
import {
  ACTOR,
  APP_ID,
  CLIENT_ID,
  createHarness,
  dumpSlackTables,
  flowParams,
  GENERATED,
  type Harness,
  INSTALL_REDIRECT,
  install,
  oauthAccess,
  T0,
} from './test/harness'
import type { SlackSessionActor } from './types'

async function begin(h: Harness, actor: SlackSessionActor = ACTOR) {
  const begun = await h.slack.beginAuthorization({ actor, purpose: 'installation' })
  if (begun.status !== 'ok') throw new Error(begun.code)
  return flowParams(begun.value.authorizationUrl).state
}

function complete(h: Harness, state: string, actor: SlackSessionActor = ACTOR) {
  return h.slack.completeAuthorization({
    actor,
    purpose: 'installation',
    callback: { state, code: 'install-code' },
  })
}

describe('installation flow', () => {
  it('builds the authorization URL from configuration, never from the request', async () => {
    const h = await createHarness()
    const begun = await h.slack.beginAuthorization({ actor: ACTOR, purpose: 'installation' })
    expect(begun.status).toBe('ok')
    if (begun.status !== 'ok') return
    const { url, state, nonce } = flowParams(begun.value.authorizationUrl)
    expect(url.origin + url.pathname).toBe('https://slack.com/oauth/v2/authorize')
    expect(url.searchParams.get('client_id')).toBe(CLIENT_ID)
    expect(url.searchParams.get('redirect_uri')).toBe(INSTALL_REDIRECT)
    expect(url.searchParams.get('scope')?.split(',')).toContain('chat:write')
    expect(state).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(nonce).toBeNull()
    expect(begun.value.expiresAt).toBe(T0 + 600_000)
    expect(dumpSlackTables(h.sqlite)).not.toContain(state)
  })

  it('stores only an encrypted credential and audits the connection', async () => {
    const h = await createHarness()
    const view = await install(h)
    expect(view).toMatchObject({
      orgId: ACTOR.orgId,
      teamId: 'T1',
      generation: 1,
      status: 'active',
    })
    const [exchange] = h.fake.of('oauth.v2.access')
    expect(exchange?.form).toEqual({ code: 'install-code', redirect_uri: INSTALL_REDIRECT })
    expect(exchange?.authorization).toBe(
      `Basic ${btoa(`${CLIENT_ID}:${GENERATED.clientCredential}`)}`,
    )
    expect(exchange?.redirect).toBe('error')
    const dump = dumpSlackTables(h.sqlite)
    expect(dump).not.toContain(GENERATED.botCredential)
    expect(dump).toContain('A256GCM')
    expect(JSON.stringify(h.audit)).not.toContain(GENERATED.botCredential)
    expect(h.audit.map((e) => e.action)).toEqual(['slack.connected'])
    expect(await h.slack.installation(ACTOR.orgId)).toEqual(view)
  })

  it('refuses a replayed state after one use, without a second exchange', async () => {
    const h = await createHarness()
    const state = await begin(h)
    h.fake.on('oauth.v2.access', oauthAccess())
    expect((await complete(h, state)).status).toBe('ok')
    expect(await complete(h, state)).toEqual({ status: 'permanent', code: 'flow_invalid' })
    expect(h.fake.of('oauth.v2.access')).toHaveLength(1)
  })

  it('refuses an expired state', async () => {
    const h = await createHarness()
    const state = await begin(h)
    h.clock.now = T0 + 600_000
    expect(await complete(h, state)).toEqual({ status: 'permanent', code: 'flow_invalid' })
    expect(h.fake.calls).toHaveLength(0)
  })

  it.each([
    ['another session', { ...ACTOR, sessionId: 'session-b' }],
    ['another User', { ...ACTOR, userId: 'user-b' }],
    ['another Organization', { ...ACTOR, orgId: 'org-b' }],
  ])('refuses a state bound to %s and leaves it to its owner', async (_label, other) => {
    const h = await createHarness()
    const state = await begin(h)
    expect(await complete(h, state, other)).toEqual({ status: 'permanent', code: 'flow_invalid' })
    expect(h.fake.calls).toHaveLength(0)
    h.fake.on('oauth.v2.access', oauthAccess())
    expect((await complete(h, state)).status).toBe('ok')
  })

  it('refuses a state presented for another purpose', async () => {
    const h = await createHarness()
    const state = await begin(h)
    const linked = await h.slack.completeAuthorization({
      actor: ACTOR,
      purpose: 'user_link',
      callback: { state, code: 'install-code' },
    })
    expect(linked).toEqual({ status: 'permanent', code: 'flow_invalid' })
  })

  it('consumes the state on a provider error callback', async () => {
    const h = await createHarness()
    const state = await begin(h)
    const denied = await h.slack.completeAuthorization({
      actor: ACTOR,
      purpose: 'installation',
      callback: { state, error: 'access_denied' },
    })
    expect(denied).toEqual({
      status: 'permanent',
      code: 'flow_invalid',
      providerCode: 'access_denied',
    })
    expect(await complete(h, state)).toEqual({ status: 'permanent', code: 'flow_invalid' })
  })

  it.each([
    ['an enterprise install', { is_enterprise_install: true }],
    ['an enterprise object', { enterprise: { id: 'E1', name: 'Grid' } }],
    ['absent Grid metadata', { enterprise: undefined, is_enterprise_install: undefined }],
  ])('refuses %s as Enterprise Grid', async (_label, access) => {
    const h = await createHarness()
    const state = await begin(h)
    h.fake.on('oauth.v2.access', oauthAccess(access))
    expect(await complete(h, state)).toEqual({ status: 'permanent', code: 'workspace_unsupported' })
    expect(await h.slack.installation(ACTOR.orgId)).toBeNull()
    expect(h.fake.of('auth.revoke')).toHaveLength(0)
  })

  it.each([
    ['another App', { app_id: 'A0OTHER' }, 'configuration_invalid'],
    ['an expiring credential', { expires_in: 43_200, refresh_token: 'r' }, 'configuration_invalid'],
    ['a missing scope', { scope: 'chat:write' }, 'missing_scope'],
    ['a malformed body', { team: null }, 'invalid_response'],
  ])('refuses %s', async (_label, access, code) => {
    const h = await createHarness()
    const state = await begin(h)
    h.fake.on('oauth.v2.access', oauthAccess(access))
    expect(await complete(h, state)).toEqual({ status: 'permanent', code })
    expect(h.audit).toHaveLength(0)
    expect(APP_ID).toBe('A0TESTAPP')
  })

  it('refuses a workspace already linked to another Organization', async () => {
    const h = await createHarness()
    await install(h)
    const other = { orgId: 'org-b', userId: 'user-b', sessionId: 'session-b' }
    const state = await begin(h, other)
    h.fake.on('oauth.v2.access', oauthAccess())
    expect(await complete(h, state, other)).toEqual({
      status: 'permanent',
      code: 'workspace_conflict',
    })
    expect(await h.slack.installation('org-b')).toBeNull()
    expect(h.fake.of('auth.revoke')).toHaveLength(0)
  })

  it('reinstalls the same workspace as generation+1 and refuses another workspace', async () => {
    const h = await createHarness()
    const first = await install(h)
    const second = await install(h)
    expect(second).toMatchObject({ installationId: first.installationId, generation: 2 })
    const state = await begin(h)
    h.fake.on('oauth.v2.access', oauthAccess({ team: { id: 'T2', name: 'Two' } }))
    expect(await complete(h, state)).toEqual({ status: 'permanent', code: 'workspace_conflict' })
    expect((await h.slack.installation(ACTOR.orgId))?.generation).toBe(2)
  })

  it('never lets an older callback replace or revoke a newer generation', async () => {
    const h = await createHarness()
    await install(h)
    const older = await begin(h)
    const newer = await begin(h)
    h.fake.on('oauth.v2.access', oauthAccess())
    expect((await complete(h, newer)).status).toBe('ok')
    h.fake.on('oauth.v2.access', oauthAccess())
    expect(await complete(h, older)).toEqual({ status: 'permanent', code: 'flow_invalid' })
    const view = await h.slack.installation(ACTOR.orgId)
    expect(view?.generation).toBe(2)
    expect(h.fake.of('auth.revoke')).toHaveLength(0)
  })

  it('fences a callback whose generation moved between consumption and commit', async () => {
    const h = await createHarness()
    await install(h)
    const state = await begin(h)
    // A concurrent reinstall committed after this transaction was opened.
    h.sqlite.prepare('UPDATE slack_installations SET generation = 2').run()
    h.fake.on('oauth.v2.access', oauthAccess())
    expect(await complete(h, state)).toEqual({
      status: 'permanent',
      code: 'installation_unavailable',
    })
    expect(h.fake.of('auth.revoke')).toHaveLength(0)
    expect(h.audit.map((e) => e.action)).toEqual(['slack.connected'])
  })

  it('cancels an earlier pending first-install flow once another commits', async () => {
    const h = await createHarness()
    const earlier = await begin(h)
    const view = await install(h)
    h.fake.on('oauth.v2.access', oauthAccess())
    expect(await complete(h, earlier)).toEqual({ status: 'permanent', code: 'flow_invalid' })
    expect(h.fake.of('oauth.v2.access')).toHaveLength(1)
    expect((await h.slack.installation(ACTOR.orgId))?.installationId).toBe(view.installationId)
  })

  it('persists no provider text that echoes the credential', async () => {
    const h = await createHarness()
    const scope = `${oauthAccess().body.scope},${GENERATED.botCredential},extra:scope`
    await install(h, ACTOR, { scope })
    const dump = dumpSlackTables(h.sqlite)
    expect(dump).not.toContain(GENERATED.botCredential)
    expect(dump).not.toContain('extra:scope')
  })

  it.each([
    ['bot credential', GENERATED.botCredential],
    ['client credential', GENERATED.clientCredential],
    ['authorization code', 'install-code'],
  ])('refuses provider metadata that echoes the %s', async (_, secret) => {
    const h = await createHarness()
    const state = await begin(h)
    h.fake.on('oauth.v2.access', oauthAccess({ team: { id: 'T1', name: `Team ${secret}` } }))
    expect(await complete(h, state)).toEqual({ status: 'permanent', code: 'invalid_response' })
    const dump = dumpSlackTables(h.sqlite)
    for (const value of [GENERATED.botCredential, GENERATED.clientCredential, 'install-code'])
      expect(dump).not.toContain(value)
    expect(h.sqlite.prepare('SELECT count(*) AS n FROM slack_installations').get()).toEqual({
      n: 0,
    })
  })
})
