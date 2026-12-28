import { describe, expect, it } from 'vitest'
import { createSlack } from '../slack'
import { captureLogs } from './fixtures'
import { ACTOR, createHarness, flowParams, GENERATED, install, oauthAccess } from './harness'

const CHANNEL = 'C123'
const OLDEST = '1700000000.000001'
const LATEST = '1700000002.000001'
const TEXT = 'marker-message-text'
const OUTSIDE = 'marker-outside-window'
const FILE_MARKER = 'marker-file-body'
const META_MARKER = 'marker-metadata-note'

const address = { kind: 'channel', slackChannelId: CHANNEL } as const
const missingScope = { status: 'permanent', code: 'missing_scope' } as const
const unavailable = { status: 'permanent', code: 'installation_unavailable' } as const
const payloadInvalid = { status: 'permanent', code: 'payload_invalid' } as const

function channelBody(overrides: Record<string, unknown> = {}) {
  return {
    body: {
      ok: true,
      channel: {
        id: CHANNEL,
        name: 'general',
        is_private: false,
        is_archived: false,
        is_member: true,
        ...overrides,
      },
    },
  }
}

function message(ts: string, extra: Record<string, unknown> = {}) {
  return { type: 'message', user: 'U123', text: TEXT, ts, ...extra }
}

async function opted() {
  const h = await createHarness({ history: true })
  const ref = await install(h)
  return {
    ...h,
    ref,
    input: { ...ref, slackChannelId: CHANNEL, oldest: OLDEST, latest: LATEST },
  }
}

describe('readChannelHistory', () => {
  it('refuses a read when history is off, with no Slack call', async () => {
    const h = await createHarness()
    expect(
      await h.slack.readChannelHistory({
        orgId: ACTOR.orgId,
        installationId: 'inst',
        generation: 1,
        slackChannelId: CHANNEL,
        oldest: OLDEST,
        latest: LATEST,
      }),
    ).toEqual(missingScope)
    expect(h.fake.calls).toEqual([])
  })

  it('requests history scopes only when opted in and refuses an install that omits them', async () => {
    const off = await createHarness()
    const begun = await off.slack.beginAuthorization({ actor: ACTOR, purpose: 'installation' })
    if (begun.status !== 'ok') throw new Error(begun.code)
    const scopes = new URL(begun.value.authorizationUrl).searchParams.get('scope')?.split(',')
    expect(scopes).not.toContain('channels:history')
    expect(scopes).not.toContain('groups:history')

    const on = await createHarness({ history: true })
    const started = await on.slack.beginAuthorization({ actor: ACTOR, purpose: 'installation' })
    if (started.status !== 'ok') throw new Error(started.code)
    const optedScopes = new URL(started.value.authorizationUrl).searchParams
      .get('scope')
      ?.split(',')
    expect(optedScopes).toEqual(
      expect.arrayContaining(['channels:history', 'groups:history', 'chat:write']),
    )
    on.fake.on('oauth.v2.access', oauthAccess())
    const done = await on.slack.completeAuthorization({
      actor: ACTOR,
      purpose: 'installation',
      callback: {
        state: flowParams(started.value.authorizationUrl).state,
        code: 'install-code',
      },
    })
    expect(done).toEqual(missingScope)
    expect(on.sqlite.prepare('SELECT COUNT(*) AS n FROM slack_installations').get()).toEqual({
      n: 0,
    })
  })

  it('refuses an installation granted before history was enabled, without opening the token', async () => {
    const h = await createHarness()
    const ref = await install(h)
    const optedIn = createSlack({ ...h.options, history: true })
    expect(
      await optedIn.readChannelHistory({
        ...ref,
        slackChannelId: CHANNEL,
        oldest: OLDEST,
        latest: LATEST,
      }),
    ).toEqual(missingScope)
    expect(h.fake.of('conversations.history')).toHaveLength(0)
    expect(h.fake.of('conversations.info')).toHaveLength(0)
    expect(JSON.stringify(h.audit)).not.toContain(GENERATED.botCredential)
  })

  it('keeps [oldest, latest), caps the page, and does not follow a replies cursor', async () => {
    const h = await opted()
    expect(await h.slack.readChannelHistory({ ...h.input, limit: 201 })).toEqual(payloadInvalid)
    expect(
      await h.slack.readChannelHistory({ ...h.input, oldest: LATEST, latest: OLDEST }),
    ).toEqual(payloadInvalid)
    expect(h.fake.of('conversations.history')).toHaveLength(0)

    h.fake.on('conversations.info', channelBody())
    h.fake.on('conversations.history', {
      body: {
        ok: true,
        messages: [
          message('1699999999.000001', { text: OUTSIDE }),
          message(OLDEST, {
            files: [{ id: 'F123', url_private: FILE_MARKER, name: FILE_MARKER }],
          }),
          message('1700000001.000001'),
          message(LATEST, { text: OUTSIDE }),
        ],
        response_metadata: { next_cursor: 'next-page' },
      },
    })
    const logs = captureLogs()
    const page = await h.slack.readChannelHistory({ ...h.input, limit: 20 })
    expect(page).toEqual({
      status: 'ok',
      value: {
        messages: [
          {
            ts: OLDEST,
            threadTs: null,
            subtype: null,
            userId: 'U123',
            text: TEXT,
            replyCount: 0,
            fileIds: ['F123'],
            metadata: null,
          },
          {
            ts: '1700000001.000001',
            threadTs: null,
            subtype: null,
            userId: 'U123',
            text: TEXT,
            replyCount: 0,
            fileIds: [],
            metadata: null,
          },
        ],
        nextCursor: expect.any(String),
      },
    })
    const serialized = JSON.stringify(page)
    expect(serialized).not.toContain(OUTSIDE)
    expect(serialized).not.toContain(FILE_MARKER)
    expect(serialized).not.toContain(GENERATED.botCredential)
    expect(logs.text()).not.toContain(TEXT)
    expect(logs.text()).not.toContain(FILE_MARKER)
    expect(JSON.stringify(h.audit)).not.toContain(TEXT)
    logs.restore()
    expect(h.fake.of('conversations.history')[0]?.form).toEqual({
      channel: CHANNEL,
      oldest: OLDEST,
      latest: LATEST,
      inclusive: 'true',
      include_all_metadata: 'true',
      limit: '20',
    })
    expect(h.fake.of('conversations.replies')).toHaveLength(0)
    if (page.status !== 'ok' || page.value.nextCursor === null) throw new Error('expected cursor')

    h.fake.on('conversations.info', channelBody())
    h.fake.on('conversations.history', { body: { ok: true, messages: [] } })
    expect(
      await h.slack.readChannelHistory({ ...h.input, cursor: page.value.nextCursor, limit: 20 }),
    ).toEqual({ status: 'ok', value: { messages: [], nextCursor: null } })
    expect(h.fake.of('conversations.history').at(-1)?.form?.cursor).toBe('next-page')
    expect(h.fake.of('conversations.history')).toHaveLength(2)
  })

  it('includes in-window thread replies and does not follow the replies cursor', async () => {
    const h = await opted()
    const parent = message(OLDEST, { reply_count: 2, thread_ts: OLDEST })
    h.fake.on('conversations.info', channelBody())
    h.fake.on('conversations.history', { body: { ok: true, messages: [parent] } })
    h.fake.on('conversations.replies', {
      body: {
        ok: true,
        messages: [
          parent,
          message('1700000001.000001', { thread_ts: OLDEST, text: 'reply-in' }),
          message(LATEST, { thread_ts: OLDEST, text: OUTSIDE }),
        ],
        response_metadata: { next_cursor: 'more-replies' },
      },
    })
    const page = await h.slack.readChannelHistory(h.input)
    expect(page).toEqual({
      status: 'ok',
      value: {
        messages: [
          expect.objectContaining({ ts: OLDEST, replyCount: 2, threadTs: OLDEST, text: TEXT }),
          expect.objectContaining({
            ts: '1700000001.000001',
            threadTs: OLDEST,
            text: 'reply-in',
          }),
        ],
        nextCursor: null,
      },
    })
    expect(JSON.stringify(page)).not.toContain(OUTSIDE)
    expect(h.fake.of('conversations.replies')).toHaveLength(1)
    expect(h.fake.of('conversations.replies')[0]?.form).toEqual({
      channel: CHANNEL,
      oldest: OLDEST,
      latest: LATEST,
      inclusive: 'true',
      include_all_metadata: 'true',
      limit: '100',
      ts: OLDEST,
    })
  })

  it('lists one thread broadcast from the replies object', async () => {
    const h = await opted()
    const parentTs = OLDEST
    const broadcastTs = '1700000001.000100'
    const otherTs = '1700000001.000050'
    const replyTs = '1700000001.000200'
    const parent = message(parentTs, { reply_count: 2, thread_ts: parentTs, text: 'parent-text' })
    h.fake.on('conversations.info', channelBody())
    h.fake.on('conversations.history', {
      body: {
        ok: true,
        messages: [
          message(otherTs, { text: 'other-text' }),
          message(broadcastTs, {
            thread_ts: parentTs,
            subtype: 'thread_broadcast',
            text: 'channel-copy',
          }),
          parent,
        ],
      },
    })
    h.fake.on('conversations.replies', {
      body: {
        ok: true,
        messages: [
          parent,
          message(broadcastTs, {
            thread_ts: parentTs,
            subtype: 'thread_broadcast',
            text: 'thread-copy',
            files: [{ id: 'F9AB', url_private: FILE_MARKER }],
          }),
          message(replyTs, { thread_ts: parentTs, text: 'plain-reply' }),
          message(LATEST, { thread_ts: parentTs, text: OUTSIDE }),
        ],
        has_more: true,
        response_metadata: { next_cursor: 'more-replies' },
      },
    })
    const logs = captureLogs()
    const page = await h.slack.readChannelHistory({ ...h.input, limit: 20 })
    expect(page).toEqual({
      status: 'ok',
      value: {
        messages: [
          expect.objectContaining({ ts: otherTs, text: 'other-text', threadTs: null }),
          expect.objectContaining({
            ts: parentTs,
            text: 'parent-text',
            replyCount: 2,
            threadTs: parentTs,
          }),
          expect.objectContaining({
            ts: broadcastTs,
            text: 'thread-copy',
            threadTs: parentTs,
            subtype: 'thread_broadcast',
            fileIds: ['F9AB'],
          }),
          expect.objectContaining({ ts: replyTs, text: 'plain-reply', threadTs: parentTs }),
        ],
        nextCursor: null,
      },
    })
    expect(JSON.stringify(page)).not.toContain('channel-copy')
    expect(JSON.stringify(page)).not.toContain(OUTSIDE)
    expect(JSON.stringify(page)).not.toContain(FILE_MARKER)
    expect(logs.text()).not.toContain('thread-copy')
    expect(logs.text()).not.toContain('channel-copy')
    logs.restore()
    expect(h.fake.of('conversations.history')[0]?.form?.limit).toBe('20')
    expect(h.fake.of('conversations.replies')).toHaveLength(1)
    expect(h.fake.of('conversations.replies')[0]?.form).toEqual({
      channel: CHANNEL,
      oldest: OLDEST,
      latest: LATEST,
      inclusive: 'true',
      include_all_metadata: 'true',
      limit: '20',
      ts: parentTs,
    })
  })

  it('lists one canonical timestamp from this page, preferring the replies object', async () => {
    const h = await opted()
    const parentTs = OLDEST
    const firstTs = '1700000001.000050'
    const broadcastTs = '1700000001.000100'
    const replyTs = '1700000001.000200'
    const parent = message(parentTs, { reply_count: 2, thread_ts: parentTs, text: 'parent-text' })
    h.fake.on('conversations.info', channelBody())
    h.fake.on('conversations.history', {
      body: {
        ok: true,
        messages: [
          message(firstTs, { text: 'first-copy' }),
          message('1700000001.0000500', { text: 'second-copy' }),
          message(broadcastTs, {
            thread_ts: parentTs,
            subtype: 'thread_broadcast',
            text: 'channel-copy',
          }),
          message('01700000001.000200', { text: 'seconds-copy' }),
          parent,
        ],
      },
    })
    h.fake.on('conversations.replies', {
      body: {
        ok: true,
        messages: [
          parent,
          message('1700000001.0001000', {
            thread_ts: parentTs,
            subtype: 'thread_broadcast',
            text: 'thread-copy',
          }),
          message(replyTs, { thread_ts: parentTs, text: 'plain-reply' }),
        ],
      },
    })
    const page = await h.slack.readChannelHistory(h.input)
    expect(page).toEqual({
      status: 'ok',
      value: {
        messages: [
          expect.objectContaining({ ts: firstTs, text: 'first-copy' }),
          expect.objectContaining({ ts: parentTs, text: 'parent-text', replyCount: 2 }),
          expect.objectContaining({
            ts: '1700000001.0001000',
            text: 'thread-copy',
            subtype: 'thread_broadcast',
          }),
          expect.objectContaining({ ts: replyTs, text: 'plain-reply' }),
        ],
        nextCursor: null,
      },
    })
    expect(JSON.stringify(page)).not.toContain('second-copy')
    expect(JSON.stringify(page)).not.toContain('channel-copy')
    expect(JSON.stringify(page)).not.toContain('seconds-copy')
  })

  it('keeps a broadcast on this page when its parent is not on this page', async () => {
    const h = await opted()
    const parentTs = '1700000000.000100'
    const broadcastTs = '1700000001.000100'
    const loneTs = '1700000001.000300'
    const loneParent = '1699999999.000001'
    h.fake.on('conversations.info', channelBody())
    h.fake.on('conversations.history', {
      body: {
        ok: true,
        has_more: true,
        messages: [
          message(loneTs, {
            thread_ts: loneParent,
            subtype: 'thread_broadcast',
            text: 'lone-copy',
          }),
          message(broadcastTs, {
            thread_ts: parentTs,
            subtype: 'thread_broadcast',
            text: 'channel-copy',
          }),
          message('1700000001.000050', { text: 'other-text' }),
        ],
        response_metadata: { next_cursor: 'page-2' },
      },
    })
    const first = await h.slack.readChannelHistory(h.input)
    expect(first).toEqual({
      status: 'ok',
      value: {
        messages: [
          expect.objectContaining({
            ts: loneTs,
            text: 'lone-copy',
            threadTs: loneParent,
            subtype: 'thread_broadcast',
          }),
          expect.objectContaining({
            ts: broadcastTs,
            text: 'channel-copy',
            threadTs: parentTs,
            subtype: 'thread_broadcast',
          }),
          expect.objectContaining({ ts: '1700000001.000050', text: 'other-text' }),
        ],
        nextCursor: expect.any(String),
      },
    })
    expect(h.fake.of('conversations.replies')).toHaveLength(0)
    if (first.status !== 'ok' || first.value.nextCursor === null) throw new Error('expected cursor')

    const parent = message(parentTs, { reply_count: 2, thread_ts: parentTs, text: 'parent-text' })
    h.fake.on('conversations.info', channelBody())
    h.fake.on('conversations.history', { body: { ok: true, messages: [parent] } })
    h.fake.on('conversations.replies', {
      body: {
        ok: true,
        messages: [
          parent,
          message('1700000000.000200', { thread_ts: parentTs, text: 'plain-reply' }),
        ],
        has_more: true,
        response_metadata: { next_cursor: 'more-replies' },
      },
    })
    const second = await h.slack.readChannelHistory({
      ...h.input,
      cursor: first.value.nextCursor,
    })
    expect(second).toEqual({
      status: 'ok',
      value: {
        messages: [
          expect.objectContaining({ ts: parentTs, text: 'parent-text', replyCount: 2 }),
          expect.objectContaining({
            ts: '1700000000.000200',
            text: 'plain-reply',
            threadTs: parentTs,
          }),
        ],
        nextCursor: null,
      },
    })
    expect(JSON.stringify(second)).not.toContain(broadcastTs)
    expect(JSON.stringify(first)).toContain('channel-copy')
    expect(h.fake.of('conversations.history').at(-1)?.form?.cursor).toBe('page-2')
    expect(h.fake.of('conversations.replies')).toHaveLength(1)
    expect(h.fake.of('conversations.replies')[0]?.form?.ts).toBe(parentTs)
    expect(h.fake.of('conversations.replies')[0]?.form?.cursor).toBeUndefined()
  })

  it('keeps a broadcast missing from the single replies page', async () => {
    const h = await opted()
    const parentTs = OLDEST
    const broadcastTs = '1700000001.000100'
    const replyTs = '1700000000.000200'
    const parent = message(parentTs, { reply_count: 3, thread_ts: parentTs, text: 'parent-text' })
    h.fake.on('conversations.info', channelBody())
    h.fake.on('conversations.history', {
      body: {
        ok: true,
        messages: [
          message(broadcastTs, {
            thread_ts: parentTs,
            subtype: 'thread_broadcast',
            text: 'channel-copy',
          }),
          parent,
        ],
      },
    })
    h.fake.on('conversations.replies', {
      body: {
        ok: true,
        messages: [parent, message(replyTs, { thread_ts: parentTs, text: 'plain-reply' })],
        has_more: true,
        response_metadata: { next_cursor: 'more-replies' },
      },
    })
    const page = await h.slack.readChannelHistory({ ...h.input, limit: 1 })
    expect(page).toEqual({
      status: 'ok',
      value: {
        messages: [
          expect.objectContaining({
            ts: broadcastTs,
            text: 'channel-copy',
            subtype: 'thread_broadcast',
            threadTs: parentTs,
          }),
          expect.objectContaining({ ts: parentTs, text: 'parent-text', replyCount: 3 }),
          expect.objectContaining({ ts: replyTs, text: 'plain-reply', threadTs: parentTs }),
        ],
        nextCursor: null,
      },
    })
    expect(h.fake.of('conversations.history')[0]?.form?.limit).toBe('1')
    expect(h.fake.of('conversations.replies')).toHaveLength(1)
    expect(h.fake.of('conversations.replies')[0]?.form?.limit).toBe('1')
    expect(h.fake.of('conversations.replies')[0]?.form?.cursor).toBeUndefined()
    expect(h.fake.of('conversations.replies')[0]?.form?.ts).toBe(parentTs)
  })

  it('returns the replies error instead of a partial broadcast page', async () => {
    const h = await opted()
    const parent = message(OLDEST, { reply_count: 1, thread_ts: OLDEST, text: 'parent-text' })
    h.fake.on('conversations.info', channelBody())
    h.fake.on('conversations.history', {
      body: {
        ok: true,
        messages: [
          parent,
          message('1700000001.000100', {
            thread_ts: OLDEST,
            subtype: 'thread_broadcast',
            text: 'channel-copy',
          }),
        ],
        response_metadata: { next_cursor: 'page-2' },
      },
    })
    h.fake.on('conversations.replies', {
      status: 429,
      headers: { 'retry-after': '17' },
      body: { ok: false, error: 'ratelimited', text: 'channel-copy' },
    })
    const limited = await h.slack.readChannelHistory(h.input)
    expect(limited).toEqual({
      status: 'retryable',
      code: 'rate_limited',
      providerCode: 'ratelimited',
      retryAfterSeconds: 17,
    })
    expect(JSON.stringify(limited)).not.toContain('channel-copy')
    expect(h.fake.of('conversations.replies')).toHaveLength(1)

    h.fake.on('conversations.info', channelBody())
    h.fake.on('conversations.history', { body: { ok: true, messages: [parent] } })
    h.fake.on('conversations.replies', { body: { ok: true, messages: [{ text: 'channel-copy' }] } })
    const invalid = await h.slack.readChannelHistory(h.input)
    expect(invalid).toEqual({ status: 'retryable', code: 'invalid_response' })
    expect(JSON.stringify(invalid)).not.toContain('channel-copy')
  })

  it('refuses another Organization before any history call', async () => {
    const h = await opted()
    expect(await h.slack.readChannelHistory({ ...h.input, orgId: 'org-b' })).toEqual(unavailable)
    expect(h.fake.of('conversations.history')).toHaveLength(0)
    expect(h.fake.of('conversations.info')).toHaveLength(0)

    h.fake.on('conversations.info', channelBody())
    h.fake.on('conversations.history', {
      body: { ok: true, messages: [], response_metadata: { next_cursor: 'page-2' } },
    })
    const first = await h.slack.readChannelHistory(h.input)
    if (first.status !== 'ok' || first.value.nextCursor === null) throw new Error('expected cursor')
    const other = await install(
      h,
      { ...ACTOR, orgId: 'org-b', userId: 'user-b', sessionId: 'session-b' },
      { team: { id: 'T2', name: 'Two' } },
    )
    expect(
      await h.slack.readChannelHistory({
        ...other,
        slackChannelId: CHANNEL,
        oldest: OLDEST,
        latest: LATEST,
        cursor: first.value.nextCursor,
      }),
    ).toEqual(unavailable)
    expect(h.fake.of('conversations.history')).toHaveLength(1)
  })

  it('classifies a missing history scope and a rate limit without leaking message text', async () => {
    const h = await opted()
    const logs = captureLogs()
    h.fake.on('conversations.info', channelBody())
    h.fake.on('conversations.history', { body: { ok: false, error: 'missing_scope', text: TEXT } })
    const missing = await h.slack.readChannelHistory(h.input)
    expect(missing).toEqual({ ...missingScope, providerCode: 'missing_scope' })
    expect(JSON.stringify(missing)).not.toContain(TEXT)

    h.fake.on('conversations.info', channelBody())
    h.fake.on('conversations.history', {
      status: 429,
      headers: { 'retry-after': '17' },
      body: { ok: false, error: 'ratelimited', text: TEXT },
    })
    const limited = await h.slack.readChannelHistory(h.input)
    expect(limited).toEqual({
      status: 'retryable',
      code: 'rate_limited',
      providerCode: 'ratelimited',
      retryAfterSeconds: 17,
    })
    expect(JSON.stringify(limited)).not.toContain(TEXT)
    expect(h.fake.of('conversations.replies')).toHaveLength(0)

    h.fake.on('conversations.info', channelBody())
    h.fake.on('conversations.history', { body: { ok: true, messages: [{ text: TEXT }] } })
    const invalid = await h.slack.readChannelHistory(h.input)
    expect(invalid).toEqual({ status: 'retryable', code: 'invalid_response' })
    expect(JSON.stringify(invalid)).not.toContain(TEXT)
    expect(logs.text()).not.toContain(TEXT)
    expect(JSON.stringify(h.audit)).not.toContain(TEXT)
    logs.restore()
  })

  it('checks the channel before reading and keeps not_in_channel permanent', async () => {
    const h = await opted()
    h.fake.on('conversations.info', channelBody({ is_archived: true }))
    expect(await h.slack.readChannelHistory(h.input)).toEqual({
      status: 'permanent',
      code: 'destination_invalid',
    })
    expect(h.fake.of('conversations.history')).toHaveLength(0)

    h.fake.on('conversations.info', channelBody())
    h.fake.on('conversations.history', { body: { ok: false, error: 'not_in_channel' } })
    expect(await h.slack.readChannelHistory(h.input)).toEqual({
      status: 'permanent',
      code: 'destination_invalid',
      providerCode: 'not_in_channel',
    })
  })

  it('round-trips an event type and opaque id, and drops every other metadata field', async () => {
    const h = await opted()
    const logs = captureLogs()
    h.fake.on('chat.postMessage', (call) => {
      expect(call.json).toEqual({
        channel: CHANNEL,
        text: 'hello',
        parse: 'none',
        unfurl_links: false,
        unfurl_media: false,
        metadata: { event_type: 'digest_posted', event_payload: { id: 'opaque-1' } },
      })
      return { body: { ok: true, channel: CHANNEL, ts: OLDEST } }
    })
    expect(
      await h.slack.postMessage({
        ...h.ref,
        address,
        message: { text: 'hello' },
        metadata: { eventType: 'digest_posted', id: 'opaque-1' },
      }),
    ).toEqual({ status: 'ok', value: { channelId: CHANNEL, ts: OLDEST } })

    h.fake.on('conversations.info', channelBody())
    h.fake.on('conversations.history', {
      body: {
        ok: true,
        messages: [
          message(OLDEST, {
            text: 'hello',
            metadata: {
              event_type: 'digest_posted',
              event_payload: { id: 'opaque-1', note: META_MARKER },
            },
          }),
        ],
      },
    })
    const page = await h.slack.readChannelHistory(h.input)
    expect(page).toEqual({
      status: 'ok',
      value: {
        messages: [
          expect.objectContaining({ metadata: { eventType: 'digest_posted', id: 'opaque-1' } }),
        ],
        nextCursor: null,
      },
    })
    expect(JSON.stringify(page)).not.toContain(META_MARKER)
    expect(logs.text()).not.toContain(META_MARKER)
    expect(logs.text()).not.toContain('hello')
    logs.restore()
  })

  it('refuses metadata that carries anything besides the event type and opaque id', async () => {
    const h = await createHarness()
    const ref = await install(h)
    const logs = captureLogs()
    const input = { ...ref, address, message: { text: 'hello' } }
    const extra = { eventType: 'digest_posted', id: 'opaque-1', note: META_MARKER }
    expect(await h.slack.postMessage({ ...input, metadata: extra })).toEqual(payloadInvalid)
    expect(
      await h.slack.postMessage({
        ...input,
        metadata: { eventType: 'digest.posted', id: 'opaque-1' },
      }),
    ).toEqual(payloadInvalid)
    expect(h.fake.of('chat.postMessage')).toHaveLength(0)
    expect(logs.text()).not.toContain(META_MARKER)
    logs.restore()
  })
})
