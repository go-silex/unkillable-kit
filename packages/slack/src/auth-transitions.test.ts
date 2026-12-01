import { describe, expect, it, vi } from 'vitest'
import { createSlack } from './slack'
import { ACTOR, createHarness, GENERATED, type Harness, install } from './test/harness'
import type { SlackInstallationRef } from './types'

const user = { id: ACTOR.userId, email: 'member@example.test', emailVerified: true } as const
const channel = { kind: 'channel', slackChannelId: 'C123' } as const
const postInput = { address: channel, message: { text: 'Hello' } } as const
const unauthorized = { body: { ok: false, error: 'invalid_auth' } } as const
const unavailable = { status: 'permanent', code: 'installation_unavailable' } as const

const lookupAnswer = {
  body: {
    ok: true,
    user: {
      id: 'U1',
      team_id: 'T1',
      deleted: false,
      is_bot: false,
      is_app_user: false,
      profile: { email: user.email },
    },
  },
}
const resolution = { status: 'ok', value: { kind: 'linked', slackUserId: 'U1', source: 'email' } }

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
  return { ...h, ref }
}

const botPaths = [
  {
    method: 'users.lookupByEmail',
    run: (h: Harness, ref: SlackInstallationRef) => h.slack.resolveUser({ ...ref, user }),
  },
  {
    method: 'users.info',
    run: (h: Harness, ref: SlackInstallationRef) => h.slack.resolveUser({ ...ref, user }),
  },
  {
    method: 'conversations.open',
    run: (h: Harness, ref: SlackInstallationRef) =>
      h.slack.postMessage({ ...ref, address: { kind: 'user', user }, message: { text: 'Hello' } }),
  },
  {
    method: 'chat.postMessage',
    run: (h: Harness, ref: SlackInstallationRef) => h.slack.postMessage({ ...ref, ...postInput }),
  },
  {
    method: 'conversations.list',
    run: (h: Harness, ref: SlackInstallationRef) => h.slack.listChannels(ref),
  },
  {
    method: 'conversations.info',
    run: (h: Harness, ref: SlackInstallationRef) =>
      h.slack.checkChannel({ ...ref, slackChannelId: 'C123' }),
  },
] as const

const transitions = [
  {
    providerCode: 'invalid_auth',
    code: 'auth_indeterminate',
    status: 'disconnecting',
    reason: 'auth_indeterminate',
    action: 'slack.auth_disabled',
  },
  {
    providerCode: 'token_revoked',
    code: 'auth_revoked',
    status: 'revoked',
    reason: 'token_revoked',
    action: 'slack.revoked',
  },
  {
    providerCode: 'account_inactive',
    code: 'auth_revoked',
    status: 'revoked',
    reason: 'account_inactive',
    action: 'slack.auth_disabled',
  },
  {
    providerCode: 'token_expired',
    code: 'token_expired',
    status: 'revoked',
    reason: 'token_expired',
    action: 'slack.auth_disabled',
  },
] as const

async function seedIdentity(h: Harness, ref: SlackInstallationRef, method: string) {
  if (method === 'users.info') {
    h.fake.on('users.lookupByEmail', lookupAnswer)
    expect(await h.slack.resolveUser({ ...ref, user })).toEqual(resolution)
  }
  if (method === 'conversations.open') {
    h.fake.on('users.lookupByEmail', lookupAnswer)
    h.fake.on('users.info', lookupAnswer)
  }
}

describe.each(botPaths)('$method authentication failures', ({ method, run }) => {
  it.each(transitions)(
    'moves to $status/$reason for $providerCode and disables sending',
    async (transition) => {
      const h = await setup()
      const { ref } = h
      await seedIdentity(h, ref, method)
      const before = installationRow(h)
      expect(before).toMatchObject({
        generation: 1,
        status: 'active',
        status_reason: null,
        token_ciphertext_json: expect.any(String),
      })
      const { providerCode, code, status, reason, action } = transition
      h.fake.on(method, { body: { ok: false, error: providerCode } })
      expect(await run(h, ref)).toEqual({ status: 'permanent', code, providerCode })
      expect(installationRow(h)).toEqual({
        ...before,
        status,
        status_reason: reason,
        ...(status === 'revoked' ? { token_ciphertext_json: null } : {}),
      })
      expect(await h.slack.installation(ref.orgId)).toMatchObject({
        generation: ref.generation,
        status,
        statusReason: reason,
      })
      expect(h.fake.of(method)).toHaveLength(1)
      const callCount = h.fake.calls.length
      expect(await run(h, ref)).toEqual(unavailable)
      expect(await h.slack.postMessage({ ...ref, ...postInput })).toEqual(unavailable)
      expect(h.fake.calls).toHaveLength(callCount)
      expect(h.audit.slice(1)).toEqual([
        {
          action,
          orgId: ref.orgId,
          installationId: ref.installationId,
          actorUserId: null,
          meta: { generation: ref.generation, reason: code, statusReason: reason },
        },
      ])
      expect(JSON.stringify(h.audit)).not.toContain(GENERATED.botCredential)
    },
  )
})

it('audits only one suspension when two in-flight bot replies both fail', async () => {
  const h = await setup()
  const input = { ...h.ref, ...postInput }
  let releasePair!: () => void
  const pair = new Promise<void>((resolve) => {
    releasePair = resolve
  })
  let arrivals = 0
  const slack = createSlack({
    ...h.options,
    fetch: async (url, init) => {
      arrivals += 1
      if (arrivals === 2) releasePair()
      await pair
      return h.fake.fetch(url, init)
    },
  })
  h.fake.on('chat.postMessage', unauthorized).on('chat.postMessage', unauthorized)
  const expected = { status: 'permanent', code: 'auth_indeterminate', providerCode: 'invalid_auth' }
  expect(await Promise.all([slack.postMessage(input), slack.postMessage(input)])).toEqual([
    expected,
    expected,
  ])
  expect(h.fake.of('chat.postMessage')).toHaveLength(2)
  expect(h.audit.map((event) => event.action)).toEqual(['slack.connected', 'slack.auth_disabled'])
})

it('does not transition or audit a newer generation when an older attempt returns invalid_auth', async () => {
  const h = await setup()
  const before = installationRow(h)
  h.fake.on('chat.postMessage', () => {
    h.sqlite.prepare('UPDATE slack_installations SET generation = 2').run()
    return unauthorized
  })
  expect(await h.slack.postMessage({ ...h.ref, ...postInput })).toEqual({
    status: 'permanent',
    code: 'auth_indeterminate',
    providerCode: 'invalid_auth',
  })
  expect(installationRow(h)).toEqual({ ...before, status: 'active', generation: 2 })
  expect(h.audit.map((event) => event.action)).toEqual(['slack.connected'])
})

it('returns the committed suspension even when the audit sink throws and logs no sensitive details', async () => {
  const h = await setup()
  const audit = vi.fn(async () => {
    throw new Error(`Unavailable for ${user.email}: ${GENERATED.botCredential}`)
  })
  const slack = createSlack({ ...h.options, audit })
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    h.fake.on('users.lookupByEmail', unauthorized)
    expect(await slack.resolveUser({ ...h.ref, user })).toEqual({
      status: 'permanent',
      code: 'auth_indeterminate',
      providerCode: 'invalid_auth',
    })
    expect(await slack.installation(h.ref.orgId)).toMatchObject({
      status: 'disconnecting',
      statusReason: 'auth_indeterminate',
    })
    expect(h.fake.of('users.lookupByEmail')).toHaveLength(1)
    expect(audit).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledExactlyOnceWith(expect.any(String))
    expect(JSON.parse(log.mock.calls[0]?.[0])).toEqual({
      event: 'slack.audit_failed',
      action: 'slack.auth_disabled',
    })
  } finally {
    log.mockRestore()
  }
})
