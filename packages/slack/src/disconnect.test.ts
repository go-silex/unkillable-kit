import { describe, expect, it } from 'vitest'
import { createSlack } from './slack'
import {
  ACTOR,
  createHarness,
  dumpSlackTables,
  GENERATED,
  type Harness,
  install,
  keyring,
  T0,
} from './test/harness'

const address = { kind: 'channel', slackChannelId: 'C123' } as const
const message = { text: 'Hello' } as const
const disconnected = { status: 'ok', value: { disconnected: true } } as const
const unavailable = { status: 'permanent', code: 'installation_unavailable' } as const
const confirmed = { body: { ok: true, revoked: true } } as const
const actionNames = (h: Harness) => h.audit.map((event) => event.action)
function installationRow(h: Harness) {
  const row = h.sqlite
    .prepare(
      'SELECT generation, status, status_reason, token_ciphertext_json FROM slack_installations',
    )
    .get()
  if (!row || typeof row !== 'object') throw new Error('Expected an installation row')
  return row
}

async function setup() {
  const h = await createHarness()
  const ref = await install(h)
  return { ...h, ref, input: { ...ref, actorUserId: ACTOR.userId } }
}

describe('disconnect', () => {
  it('disables sending before revocation, then purges the installation, links, hints and transactions', async () => {
    const h = await setup()
    const { ref } = h
    h.sqlite
      .prepare(
        "INSERT INTO slack_user_links (installation_id, org_id, user_id, team_id, issuer, subject, slack_user_id, created_at, updated_at) VALUES (?, ?, ?, 'T1', 'https://slack.com', 'UOIDC', 'UOIDC', ?, ?)",
      )
      .run(ref.installationId, ref.orgId, ACTOR.userId, T0, T0)
    const email = 'another@example.test'
    h.fake.on('users.lookupByEmail', {
      body: {
        ok: true,
        user: {
          id: 'U2',
          team_id: 'T1',
          deleted: false,
          is_bot: false,
          is_app_user: false,
          profile: { email },
        },
      },
    })
    expect(
      await h.slack.resolveUser({ ...ref, user: { id: 'user-b', email, emailVerified: true } }),
    ).toEqual({ status: 'ok', value: { kind: 'linked', slackUserId: 'U2', source: 'email' } })
    expect((await h.slack.beginAuthorization({ actor: ACTOR, purpose: 'user_link' })).status).toBe(
      'ok',
    )
    expect(
      dumpSlackTables(h.sqlite)
        .split('\n')
        .map((table) => JSON.parse(table).length),
    ).toEqual([1, 1, 1, 1])
    const before = installationRow(h)
    let beforeRevoke: unknown
    let auditBeforeRevoke: unknown
    h.fake.on('auth.revoke', () => {
      beforeRevoke = installationRow(h)
      auditBeforeRevoke = h.audit[1]
      return confirmed
    })
    expect(await h.slack.disconnect(h.input)).toEqual(disconnected)
    expect(beforeRevoke).toEqual({
      ...before,
      status: 'disconnecting',
      status_reason: 'revocation_requested',
    })
    expect(auditBeforeRevoke).toEqual({
      action: 'slack.disconnect_requested',
      orgId: ref.orgId,
      installationId: ref.installationId,
      actorUserId: ACTOR.userId,
      meta: { generation: ref.generation },
    })
    expect(await h.slack.installation(ref.orgId)).toBeNull()
    expect(dumpSlackTables(h.sqlite)).toBe('[]\n[]\n[]\n[]')
    expect(actionNames(h)).toEqual([
      'slack.connected',
      'slack.disconnect_requested',
      'slack.disconnected',
    ])
    expect(h.audit[2]).toEqual({
      action: 'slack.disconnected',
      orgId: ref.orgId,
      installationId: ref.installationId,
      actorUserId: ACTOR.userId,
      meta: { generation: ref.generation },
    })
    expect(h.fake.of('auth.revoke').map((call) => call.authorization)).toEqual([
      `Bearer ${GENERATED.botCredential}`,
    ])
  })

  it.each([
    ['network failure', 'network', { status: 'retryable', code: 'network_error' }],
    [
      'HTTP 503',
      { status: 503 },
      { status: 'retryable', code: 'provider_unavailable', providerCode: 'http_503' },
    ],
    [
      'HTTP 429',
      { status: 429, headers: { 'Retry-After': '7' } },
      {
        status: 'retryable',
        code: 'rate_limited',
        providerCode: 'ratelimited',
        retryAfterSeconds: 7,
      },
    ],
    [
      'missing revoked flag',
      { body: { ok: true } },
      { status: 'retryable', code: 'invalid_response' },
    ],
    [
      'revoked false',
      { body: { ok: true, revoked: false } },
      { status: 'retryable', code: 'invalid_response' },
    ],
    [
      'unknown refusal',
      { body: { ok: false, error: 'unfamiliar_error' } },
      { status: 'permanent', code: 'provider_error', providerCode: 'unfamiliar_error' },
    ],
  ] as const)(
    'retains the disabled credential on %s and revokes only on explicit retry',
    async (_label, answer, expected) => {
      const h = await setup()
      const before = installationRow(h)
      h.fake.on('auth.revoke', answer).on('auth.revoke', confirmed)
      expect(await h.slack.disconnect(h.input)).toEqual(expected)
      expect(installationRow(h)).toEqual({
        ...before,
        status: 'disconnecting',
        status_reason: 'revocation_requested',
      })
      expect(actionNames(h)).toEqual(['slack.connected', 'slack.disconnect_requested'])
      expect(await h.slack.installation(h.ref.orgId)).toMatchObject({
        status: 'disconnecting',
        statusReason: 'revocation_requested',
        generation: h.ref.generation,
      })
      expect(await h.slack.postMessage({ ...h.ref, address, message })).toEqual(unavailable)
      expect(h.fake.calls.map((call) => call.method)).toEqual(['oauth.v2.access', 'auth.revoke'])
      expect(await h.slack.disconnect(h.input)).toEqual(disconnected)
      expect(h.fake.of('auth.revoke').map((call) => call.authorization)).toEqual([
        `Bearer ${GENERATED.botCredential}`,
        `Bearer ${GENERATED.botCredential}`,
      ])
      expect(await h.slack.installation(h.ref.orgId)).toBeNull()
      expect(actionNames(h)).toEqual([
        'slack.connected',
        'slack.disconnect_requested',
        'slack.disconnected',
      ])
    },
  )

  it('keeps invalid_auth indeterminate, audits it once and can later revoke the same bot credential', async () => {
    const h = await setup()
    const before = installationRow(h)
    const refusal = { body: { ok: false, error: 'invalid_auth' } }
    h.fake.on('auth.revoke', refusal).on('auth.revoke', refusal).on('auth.revoke', confirmed)
    const expected = {
      status: 'permanent',
      code: 'auth_indeterminate',
      providerCode: 'invalid_auth',
    }
    expect(await h.slack.disconnect(h.input)).toEqual(expected)
    expect(await h.slack.disconnect(h.input)).toEqual(expected)
    expect(installationRow(h)).toEqual({
      ...before,
      status: 'disconnecting',
      status_reason: 'auth_indeterminate',
    })
    expect(actionNames(h)).toEqual([
      'slack.connected',
      'slack.disconnect_requested',
      'slack.auth_disabled',
    ])
    expect(await h.slack.postMessage({ ...h.ref, address, message })).toEqual(unavailable)
    expect(h.fake.calls.map((call) => call.method)).toEqual([
      'oauth.v2.access',
      'auth.revoke',
      'auth.revoke',
    ])
    expect(await h.slack.disconnect(h.input)).toEqual(disconnected)
    expect(h.fake.of('auth.revoke')[2]?.authorization).toBe(`Bearer ${GENERATED.botCredential}`)
    expect(actionNames(h)).toEqual([
      'slack.connected',
      'slack.disconnect_requested',
      'slack.auth_disabled',
      'slack.disconnected',
    ])
  })

  it.each(['token_revoked', 'account_inactive', 'token_expired'])(
    'purges locally when revocation reports %s',
    async (error) => {
      const h = await setup()
      h.fake.on('auth.revoke', { body: { ok: false, error } })
      expect(await h.slack.disconnect(h.input)).toEqual(disconnected)
      expect(await h.slack.installation(h.ref.orgId)).toBeNull()
      expect(actionNames(h)).toEqual([
        'slack.connected',
        'slack.disconnect_requested',
        'slack.disconnected',
      ])
    },
  )

  it('purges a row already revoked by a bot response without calling auth.revoke', async () => {
    const h = await setup()
    h.fake.on('chat.postMessage', { body: { ok: false, error: 'token_revoked' } })
    expect(await h.slack.postMessage({ ...h.ref, address, message })).toEqual({
      status: 'permanent',
      code: 'auth_revoked',
      providerCode: 'token_revoked',
    })
    expect(await h.slack.disconnect(h.input)).toEqual(disconnected)
    expect(await h.slack.installation(h.ref.orgId)).toBeNull()
    expect(h.fake.of('auth.revoke')).toHaveLength(0)
    expect(actionNames(h)).toEqual(['slack.connected', 'slack.revoked', 'slack.disconnected'])
  })

  it('keeps disconnecting if the vault key is lost and makes no revocation call', async () => {
    const h = await setup()
    const before = installationRow(h)
    const slack = createSlack({ ...h.options, keyring: await keyring() })
    expect(await slack.disconnect(h.input)).toEqual({
      status: 'permanent',
      code: 'secret_unavailable',
    })
    expect(installationRow(h)).toEqual({
      ...before,
      status: 'disconnecting',
      status_reason: 'revocation_requested',
    })
    expect(h.fake.of('auth.revoke')).toHaveLength(0)
    expect(actionNames(h)).toEqual(['slack.connected', 'slack.disconnect_requested'])
  })

  it('lets an admin revoke the retained bot credential after a bot call suspended it', async () => {
    const h = await setup()
    h.fake.on('chat.postMessage', { body: { ok: false, error: 'invalid_auth' } })
    expect(await h.slack.postMessage({ ...h.ref, address, message })).toEqual({
      status: 'permanent',
      code: 'auth_indeterminate',
      providerCode: 'invalid_auth',
    })
    expect(h.fake.of('auth.revoke')).toHaveLength(0)
    h.fake.on('auth.revoke', confirmed)
    expect(await h.slack.disconnect(h.input)).toEqual(disconnected)
    expect(h.fake.of('auth.revoke').map((call) => call.authorization)).toEqual([
      `Bearer ${GENERATED.botCredential}`,
    ])
    expect(await h.slack.installation(h.ref.orgId)).toBeNull()
    expect(actionNames(h)).toEqual(['slack.connected', 'slack.auth_disabled', 'slack.disconnected'])
  })

  it('refuses a stale generation without changing the installation or calling Slack', async () => {
    const h = await setup()
    const current = await install(h)
    expect(await h.slack.disconnect(h.input)).toEqual(unavailable)
    expect(await h.slack.installation(h.ref.orgId)).toEqual(current)
    expect(h.fake.of('auth.revoke')).toHaveLength(0)
    expect(actionNames(h)).toEqual(['slack.connected', 'slack.connected'])
  })
})
