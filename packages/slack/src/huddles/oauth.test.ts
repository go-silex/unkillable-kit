import { describe, expect, it, vi } from 'vitest'
import { aesKey } from '../test/harness'
import { createVault } from '../vault'
import { createSlackHuddles } from '.'
import type { HuddleSubject, SlackHuddlesOptions } from './types'

const scopes =
  'files:read,im:read,im:history,mpim:read,mpim:history,channels:read,channels:history,groups:read,groups:history'
const credential = ['synthetic', 'credential'].join('-')
const subject: HuddleSubject = {
  orgId: 'org',
  installationId: 'install',
  generation: 1,
  teamId: 'T123',
  userId: 'user',
  slackUserId: 'U123',
  membershipId: 'member',
  consentId: 'consent',
}
const approval = {
  teamId: subject.teamId,
  canvasId: 'F123',
  transcriptId: 'F456',
  channelId: 'D1',
  startedAt: 1700000000000,
  endedAt: 1700000300000,
  participantIds: [subject.slackUserId],
}
const granted = () => ({
  ok: true,
  app_id: 'A123',
  team: { id: 'T123' },
  is_enterprise_install: false,
  enterprise: null,
  authed_user: { id: 'U123', access_token: credential, token_type: 'user', scope: scopes },
})

async function setup(
  responder: (url: URL, init: RequestInit) => Response | Promise<Response>,
  active = async () => true,
) {
  const key = await aesKey()
  const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) =>
    responder(new URL(String(url)), init ?? {}),
  )
  const options: SlackHuddlesOptions = {
    clientId: 'client',
    clientSecret: credential,
    expectedAppId: 'A123',
    redirectUri: 'https://app.example/callback',
    deploymentId: 'deployment',
    crypto,
    keyring: { current: { id: 'key', key } },
    fetch,
    isActive: active,
  }
  return { slack: createSlackHuddles(options), fetch, options }
}

describe('personal huddle authorization', () => {
  it('uses only user scopes and returns an encrypted grant; revocation uses that user token', async () => {
    const { slack, fetch } = await setup((url) =>
      Response.json(
        url.pathname.endsWith('oauth.v2.access') ? granted() : { ok: true, revoked: true },
      ),
    )
    const url = new URL(slack.authorize({ state: 'state', teamId: 'T123' }))
    expect(url.searchParams.get('user_scope')).toBe(scopes)
    expect(url.searchParams.get('scope')).toBeNull()
    expect(url.searchParams.get('team')).toBe('T123')
    const result = await slack.connect(subject, 'code')
    expect(result.status).toBe('ok')
    if (result.status !== 'ok') return
    expect(JSON.stringify(result)).not.toContain(credential)
    expect(await slack.revoke(result.value)).toEqual({ status: 'ok', value: true })
    expect(fetch.mock.calls[1]?.[1]?.headers).toMatchObject({
      authorization: `Bearer ${credential}`,
    })
  })

  it.each([
    ['app', { app_id: 'A999' }, 'configuration_invalid'],
    ['workspace', { team: { id: 'T999' } }, 'identity_invalid'],
    ['user', { authed_user: { ...granted().authed_user, id: 'U999' } }, 'identity_invalid'],
    ['scopes', { authed_user: { ...granted().authed_user, scope: 'files:read' } }, 'missing_scope'],
    ['bot token', { access_token: credential }, 'configuration_invalid'],
    [
      'expiring token',
      { authed_user: { ...granted().authed_user, expires_in: 100 } },
      'configuration_invalid',
    ],
  ])('refuses mismatched %s', async (_label, change, code) => {
    const { slack } = await setup(() => Response.json({ ...granted(), ...change }))
    expect(await slack.connect(subject, 'code')).toMatchObject({ status: 'permanent', code })
  })

  it('binds every identity coordinate and deployment to the ciphertext', async () => {
    const { slack, fetch, options } = await setup(() => Response.json(granted()))
    const result = await slack.connect(subject, 'code')
    if (result.status !== 'ok') throw new Error('connect failed')
    for (const change of [
      { orgId: 'other' },
      { installationId: 'other' },
      { generation: 2 },
      { teamId: 'T999' },
      { userId: 'other' },
      { slackUserId: 'U999' },
      { membershipId: 'other' },
      { consentId: 'other' },
    ]) {
      expect(await slack.revoke({ ...result.value, ...change })).toMatchObject({
        status: 'permanent',
        code: 'secret_unavailable',
      })
    }
    expect(
      await createSlackHuddles({ ...options, deploymentId: 'other' }).revoke(result.value),
    ).toMatchObject({ status: 'permanent', code: 'secret_unavailable' })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('rejects bot envelopes and a replay refused by Slack', async () => {
    let calls = 0
    const { slack, options } = await setup(() =>
      Response.json(++calls === 1 ? granted() : { ok: false, error: 'code_already_used' }),
    )
    const result = await slack.connect(subject, 'code')
    if (result.status !== 'ok') throw new Error('connect failed')
    const botCiphertext = await createVault(options.keyring, crypto, options.deploymentId).seal(
      credential,
      subject,
    )
    expect(await slack.revoke({ ...result.value, ciphertext: botCiphertext })).toMatchObject({
      status: 'permanent',
      code: 'secret_unavailable',
    })
    expect(await slack.connect(subject, 'code')).toMatchObject({
      status: 'permanent',
      code: 'flow_invalid',
    })
  })

  it('checks active authority before each read request and drops the remaining calls', async () => {
    let checks = 0
    const { slack, fetch } = await setup(
      (url) =>
        Response.json(
          url.pathname.endsWith('oauth.v2.access')
            ? granted()
            : {
                ok: true,
                file: { id: 'F123', is_huddle_canvas: true, huddle_transcript_file_id: 'F456' },
              },
        ),
      async () => ++checks === 1,
    )
    const result = await slack.connect(subject, 'code')
    if (result.status !== 'ok') throw new Error('connect failed')
    expect(
      await slack.read(
        result.value,
        { canvasId: 'F123', transcriptId: 'F456', approvedChannelIds: [] },
        approval,
      ),
    ).toMatchObject({ status: 'permanent', code: 'installation_unavailable' })
    expect(checks).toBe(2)
    expect(fetch).toHaveBeenCalledTimes(2)
    const [url, init] = fetch.mock.calls[1] ?? []
    expect(String(url)).toContain('/api/files.info?file=F123')
    expect(init?.method).toBe('GET')
    expect(init?.body).toBeUndefined()
  })

  it('reads an unlisted channel only under the explicit policy and current Slack access', async () => {
    const thread = '1700000000.123456'
    let readable = true
    const { slack, fetch } = await setup((url) => {
      if (url.pathname.endsWith('oauth.v2.access')) return Response.json(granted())
      if (url.pathname.endsWith('conversations.info'))
        return Response.json(
          readable
            ? { ok: true, channel: { id: 'C9', is_channel: true, context_team_id: 'T123' } }
            : { ok: false, error: 'channel_not_found' },
        )
      const file =
        url.searchParams.get('file') === 'F123'
          ? {
              id: 'F123',
              is_huddle_canvas: true,
              huddle_transcript_file_id: 'F456',
              huddle_date_start: 1700000000,
              huddle_date_end: 1700000300,
              huddle_participant_ids: ['U123'],
              shares: { private: { C9: [{ thread_ts: thread }] } },
            }
          : {
              id: 'F456',
              filetype: 'huddle_transcript',
              huddle_transcription: {
                channel_id: 'C9',
                date_start: 1700000100,
                ...(url.searchParams.has('include_transcription') && {
                  lines: [{ user_id: 'U123', contents: 'synthetic line' }],
                }),
              },
            }
      return Response.json({ ok: true, file })
    })
    const grant = await slack.connect(subject, 'code')
    if (grant.status !== 'ok') throw new Error('connect failed')
    const files = { canvasId: 'F123', transcriptId: 'F456' }
    const every = { ...files, approvedChannelIds: 'all_accessible' } as const
    const inspected = await slack.inspect(grant.value, every)
    if (inspected.status !== 'ok' || !inspected.value) throw new Error('missing proof')
    expect(inspected.value).toEqual({ ...approval, channelId: 'C9', conversation: 'channel' })
    const textRequests = () =>
      fetch.mock.calls.filter(([url]) => String(url).includes('include_transcription'))
    const listed = { ...files, approvedChannelIds: [] }
    expect(await slack.read(grant.value, listed, inspected.value)).toEqual({
      status: 'ok',
      value: null,
    })
    expect(textRequests()).toHaveLength(0)
    expect(await slack.read(grant.value, every, inspected.value)).toMatchObject({
      status: 'ok',
      value: { channelId: 'C9', lines: [{ userId: 'U123', text: 'synthetic line' }] },
    })
    expect(textRequests()).toHaveLength(1)
    readable = false
    expect(await slack.read(grant.value, every, inspected.value)).toMatchObject({
      status: 'permanent',
      code: 'destination_invalid',
    })
    expect(textRequests()).toHaveLength(1)
  })

  it('verifies the bound personal identity and refuses revoked or uncertain credentials', async () => {
    let answer: Record<string, unknown> = { ok: true, team_id: 'T123', user_id: 'U123' }
    const { slack, fetch } = await setup((url) =>
      Response.json(url.pathname.endsWith('oauth.v2.access') ? granted() : answer),
    )
    const result = await slack.connect(subject, 'code')
    if (result.status !== 'ok') throw new Error('connect failed')
    expect(await slack.verify(result.value)).toEqual({ status: 'ok', value: true })
    expect(String(fetch.mock.calls[1]?.[0])).toBe('https://slack.com/api/auth.test')
    expect(fetch.mock.calls[1]?.[1]).toMatchObject({
      method: 'POST',
      body: '',
      headers: { authorization: `Bearer ${credential}` },
    })
    for (const invalid of [
      { ok: true, team_id: 'T999', user_id: 'U123' },
      { ok: true, team_id: 'T123', user_id: 'U999' },
      { ok: true, team_id: 'T123' },
      { ok: true, team_id: 'T123', user_id: 'U123', bot_id: 'B123' },
    ]) {
      answer = invalid
      expect(await slack.verify(result.value)).toMatchObject({
        status: 'permanent',
        code: 'identity_invalid',
      })
    }
    answer = { ok: false, error: 'token_revoked' }
    expect(await slack.verify(result.value)).toMatchObject({
      status: 'permanent',
      code: 'auth_revoked',
    })
  })

  it('aborts an in-flight verification and refuses a request after the deadline', async () => {
    let start!: () => void
    const started = new Promise<void>((resolve) => {
      start = resolve
    })
    const { slack, fetch } = await setup((url, init) => {
      if (url.pathname.endsWith('oauth.v2.access')) return Response.json(granted())
      start()
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    })
    const result = await slack.connect(subject, 'code')
    if (result.status !== 'ok') throw new Error('connect failed')
    const controller = new AbortController()
    const verification = slack.verify(result.value, controller.signal)
    await started
    controller.abort()
    expect(await verification).toMatchObject({ status: 'retryable', code: 'network_error' })
    expect(await slack.verify(result.value, controller.signal)).toMatchObject({
      status: 'retryable',
      code: 'network_error',
    })
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('does not start the next read after cancellation during a provider response', async () => {
    const controller = new AbortController()
    const { slack, fetch } = await setup((url) => {
      if (url.pathname.endsWith('oauth.v2.access')) return Response.json(granted())
      controller.abort()
      return Response.json({
        ok: true,
        file: { id: 'F123', is_huddle_canvas: true, huddle_transcript_file_id: 'F456' },
      })
    })
    const result = await slack.connect(subject, 'code')
    if (result.status !== 'ok') throw new Error('connect failed')
    expect(
      await slack.read(
        result.value,
        {
          canvasId: 'F123',
          transcriptId: 'F456',
          approvedChannelIds: [],
          signal: controller.signal,
        },
        approval,
      ),
    ).toMatchObject({ status: 'retryable', code: 'network_error' })
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('does not disclose provider errors', async () => {
    const { slack } = await setup(() => Response.json({ ok: false, error: credential }))
    const result = await slack.connect(subject, 'code')
    expect(JSON.stringify(result)).not.toContain(credential)
    expect(result.status).toBe('permanent')
  })
})
