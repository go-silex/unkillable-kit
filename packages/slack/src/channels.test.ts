import { describe, expect, it } from 'vitest'
import { base64url, fromBase64url } from './encoding'
import { ACTOR, createHarness, GENERATED, install } from './test/harness'

const conversation = (id: string, name: string, overrides: Record<string, unknown> = {}) => ({
  id,
  name,
  is_private: false,
  is_archived: false,
  ...overrides,
})
const channelId = 'C123'
const destinationInvalid = { status: 'permanent', code: 'destination_invalid' }
const installationUnavailable = { status: 'permanent', code: 'installation_unavailable' }

async function setup() {
  const h = await createHarness()
  const ref = await install(h)
  return { ...h, ref }
}

const providerPage = (next_cursor: string) => ({
  body: { ok: true, channels: [], response_metadata: { next_cursor } },
})

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'

function looseBytes(text: string): number[] {
  const padded = text.replaceAll('-', '+').replaceAll('_', '/')
  const binary = atob(padded + '='.repeat((4 - (padded.length % 4)) % 4))
  return [...binary].map((char) => char.charCodeAt(0))
}

function paddingOnlyTwin(cursor: string): string {
  const unused = cursor.length % 4 === 2 ? 4 : cursor.length % 4 === 3 ? 2 : 0
  const last = ALPHABET.indexOf(cursor.at(-1) ?? '')
  if (unused === 0 || last < 0) throw new Error('Expected unused base64url bits')
  const dataMask = (0b111111 << unused) & 0b111111
  const index = ALPHABET.split('').findIndex(
    (_char, candidate) => candidate !== last && (candidate & dataMask) === (last & dataMask),
  )
  const twin = cursor.slice(0, -1) + ALPHABET[index]
  if (index < 0 || twin === cursor) throw new Error('Expected a padding-only twin')
  return twin
}

function forgedTag(cursor: string): string {
  const bytes = fromBase64url(cursor)
  if (!bytes || bytes.byteLength <= 16) throw new Error('Expected a sealed cursor')
  const forged = new Uint8Array(bytes)
  forged[forged.byteLength - 1] ^= 0x01
  return base64url(forged)
}

describe('listChannels', () => {
  it('lists only public or joined private channels and reports all kinds of sharing', async () => {
    const h = await setup()
    h.fake.on('conversations.list', {
      body: {
        ok: true,
        channels: [
          conversation('C123', 'public', { is_member: false }),
          conversation('G123', 'private', { is_private: true, is_member: true, is_shared: true }),
          conversation('C234', 'external', { is_ext_shared: true }),
          conversation('C345', 'organization', { is_org_shared: true }),
          conversation('C456', 'archived', { is_archived: true }),
          conversation('D567', 'im', { is_im: true }),
          conversation('G678', 'mpim', { is_mpim: true }),
          conversation('G789', 'inaccessible', { is_private: true, is_member: false }),
        ],
      },
    })
    expect(await h.slack.listChannels({ ...h.ref, limit: 37 })).toEqual({
      status: 'ok',
      value: {
        items: [
          { id: 'C123', name: 'public', isPrivate: false, isShared: false },
          { id: 'G123', name: 'private', isPrivate: true, isShared: true },
          { id: 'C234', name: 'external', isPrivate: false, isShared: true },
          { id: 'C345', name: 'organization', isPrivate: false, isShared: true },
        ],
        nextCursor: null,
      },
    })
    expect(h.fake.of('conversations.list')).toEqual([
      {
        method: 'conversations.list',
        authorization: `Bearer ${GENERATED.botCredential}`,
        form: { types: 'public_channel,private_channel', exclude_archived: 'true', limit: '37' },
        json: undefined,
        redirect: 'error',
      },
    ])
  })

  it.each(['dGVhbT1UQjE=+/', 'x'.repeat(512)])(
    'round-trips an opaque cursor even for an empty page (%#)',
    async (providerCursor) => {
      const h = await setup()
      h.fake
        .on('conversations.list', providerPage(providerCursor))
        .on('conversations.list', providerPage(''))
      const first = await h.slack.listChannels({ ...h.ref, limit: 200 })
      expect(first).toEqual({ status: 'ok', value: { items: [], nextCursor: expect.any(String) } })
      if (first.status !== 'ok' || first.value.nextCursor === null)
        throw new Error('Expected a cursor')
      const cursor = first.value.nextCursor
      expect(cursor).not.toContain(providerCursor)
      expect(h.fake.of('conversations.list')).toHaveLength(1)
      expect(await h.slack.listChannels({ ...h.ref, cursor, limit: 1 })).toEqual({
        status: 'ok',
        value: { items: [], nextCursor: null },
      })
      expect(h.fake.of('conversations.list').map((call) => call.form)).toEqual([
        { types: 'public_channel,private_channel', exclude_archived: 'true', limit: '200' },
        {
          types: 'public_channel,private_channel',
          exclude_archived: 'true',
          limit: '1',
          cursor: providerCursor,
        },
      ])
    },
  )

  it('refuses another installation or generation’s cursor before calling Slack', async () => {
    const h = await setup()
    const otherActor = { ...ACTOR, orgId: 'org-other' }
    const other = await install(h, otherActor, { team: { id: 'T2', name: 'Workspace Two' } })
    h.fake.on('conversations.list', providerPage('opaque-next-page'))
    const first = await h.slack.listChannels(h.ref)
    if (first.status !== 'ok' || first.value.nextCursor === null)
      throw new Error('Expected a cursor')
    const cursor = first.value.nextCursor
    const reinstalled = await install(h)
    expect(await h.slack.listChannels({ ...other, cursor })).toEqual(installationUnavailable)
    expect(await h.slack.listChannels({ ...reinstalled, cursor })).toEqual(installationUnavailable)
    expect(h.fake.of('conversations.list')).toHaveLength(1)
  })

  it('refuses a forged cursor before calling Slack', async () => {
    const h = await setup()
    h.fake.on('conversations.list', providerPage('opaque-next-page'))
    const first = await h.slack.listChannels(h.ref)
    if (first.status !== 'ok' || first.value.nextCursor === null)
      throw new Error('Expected a cursor')
    const cursor = first.value.nextCursor
    const twin = paddingOnlyTwin(cursor)
    expect(looseBytes(twin)).toEqual(looseBytes(cursor))
    expect(fromBase64url(twin)).toBeNull()
    expect(await h.slack.listChannels({ ...h.ref, cursor: twin })).toEqual({
      status: 'permanent',
      code: 'payload_invalid',
    })
    expect(h.fake.of('conversations.list')).toHaveLength(1)
    const forged = forgedTag(cursor)
    expect(fromBase64url(forged)?.byteLength).toBe(fromBase64url(cursor)?.byteLength)
    expect(await h.slack.listChannels({ ...h.ref, cursor: forged })).toEqual(
      installationUnavailable,
    )
    expect(h.fake.of('conversations.list')).toHaveLength(1)
  })

  it.each([
    { limit: 0 },
    { limit: 201 },
    { limit: 1.5 },
    { cursor: 'not base64!' },
    { cursor: 'e30' },
  ])('refuses malformed pagination input %j with no network', async (pagination) => {
    const h = await setup()
    expect(await h.slack.listChannels({ ...h.ref, ...pagination })).toEqual({
      status: 'permanent',
      code: 'payload_invalid',
    })
    expect(h.fake.calls.map((call) => call.method)).toEqual(['oauth.v2.access'])
  })
})

describe('checkChannel', () => {
  it('returns the view of a joined private channel', async () => {
    const h = await setup()
    const slackChannelId = 'G123'
    h.fake.on('conversations.info', {
      body: {
        ok: true,
        channel: conversation(slackChannelId, 'private', {
          is_private: true,
          is_member: true,
          is_ext_shared: true,
        }),
      },
    })
    expect(await h.slack.checkChannel({ ...h.ref, slackChannelId })).toEqual({
      status: 'ok',
      value: { id: 'G123', name: 'private', isPrivate: true, isShared: true },
    })
    expect(h.fake.of('conversations.info').map((call) => call.form)).toEqual([{ channel: 'G123' }])
  })

  it.each([
    ['archived', { is_archived: true }],
    ['private non-member', { is_private: true, is_member: false }],
    ['IM', { is_im: true }],
    ['MPIM', { is_mpim: true }],
  ])('refuses %s channels', async (_label, flags) => {
    const h = await setup()
    h.fake.on('conversations.info', {
      body: { ok: true, channel: conversation(channelId, 'inaccessible', flags) },
    })
    expect(await h.slack.checkChannel({ ...h.ref, slackChannelId: channelId })).toEqual(
      destinationInvalid,
    )
    expect(h.fake.of('conversations.info')).toHaveLength(1)
  })

  it('rejects a channel name in place of its ID without network', async () => {
    const h = await setup()
    expect(await h.slack.checkChannel({ ...h.ref, slackChannelId: '#general' })).toEqual(
      destinationInvalid,
    )
    expect(h.fake.calls.map((call) => call.method)).toEqual(['oauth.v2.access'])
  })
})
