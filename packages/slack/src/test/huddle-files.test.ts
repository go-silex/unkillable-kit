import { describe, expect, it, vi } from 'vitest'
import { inspectHuddle, listHuddles, readHuddle } from '../huddles/files'
import type { HuddleCall, HuddleDocument, HuddleRead, HuddleSubject } from '../huddles/types'

const subject: HuddleSubject = {
  orgId: 'org',
  installationId: 'install',
  generation: 1,
  teamId: 'T123',
  userId: 'user',
  slackUserId: 'U1',
  membershipId: 'member',
  consentId: 'consent',
}
const input = { canvasId: 'F1', transcriptId: 'F2', approvedChannelIds: ['C1'] }
const start = 1700000000
const root = '1700000000.123456'
const none = { status: 'ok', value: null }
const approval = {
  teamId: subject.teamId,
  canvasId: input.canvasId,
  transcriptId: input.transcriptId,
  channelId: 'D1',
  startedAt: start * 1000,
  endedAt: (start + 300) * 1000,
  participantIds: ['U1', 'U2'],
}

function fixture(
  kind: HuddleDocument['conversation'] = 'im',
  channel = kind === 'im' ? 'D1' : kind === 'mpim' ? 'G1' : 'C1',
) {
  const canvas: Record<string, unknown> = {
    id: 'F1',
    is_huddle_canvas: true,
    huddle_transcript_file_id: 'F2',
    title: 'Meeting\u0000title',
    shares: { private: { [channel]: [{ thread_ts: root }] } },
  }
  const metadata: Record<string, unknown> = { id: 'F2', filetype: 'huddle_transcript' }
  const transcript: Record<string, unknown> = {
    ...metadata,
    huddle_transcription: {
      channel_id: channel,
      date_start: start + 120,
      lines: [
        { user_id: 'U1', contents: 'hello\u0000world' },
        { user_id: 'U2', contents: 'hi' },
      ],
    },
  }
  const conversation: Record<string, unknown> = {
    id: channel,
    context_team_id: 'T123',
    is_im: kind === 'im',
    is_mpim: kind === 'mpim',
    is_channel: kind === 'channel',
  }
  const room: Record<string, unknown> = {
    call_family: 'huddle',
    has_ended: true,
    date_start: start,
    date_end: start + 300,
    channels: [channel],
    attached_file_ids: ['F1'],
    thread_root_ts: root,
    canvas_thread_ts: root,
    participant_history: ['U2', 'U1'],
  }
  const message: Record<string, unknown> = {
    subtype: 'huddle_thread',
    team: 'T123',
    channel,
    ts: root,
    room,
    text: 'ordinary private text',
  }
  const history: Record<string, unknown> = { has_more: false, messages: [message] }
  const call = vi.fn<HuddleCall>(async (method, form) => {
    if (method === 'files.info')
      return {
        status: 'ok',
        value: {
          file: form.file === 'F1' ? canvas : form.include_transcription ? transcript : metadata,
        },
      }
    if (method === 'conversations.info') return { status: 'ok', value: { channel: conversation } }
    if (method === 'conversations.history') return { status: 'ok', value: history }
    throw new Error('unexpected request')
  })
  return { canvas, metadata, transcript, conversation, room, message, history, call, channel }
}

function textCalls(call: ReturnType<typeof fixture>['call']) {
  return call.mock.calls.filter(
    ([method, form]) => method === 'files.info' && form.include_transcription,
  )
}

describe('huddle discovery', () => {
  it('projects bounded references without titles', async () => {
    const call = vi.fn<HuddleCall>(async () => ({
      status: 'ok',
      value: {
        files: [
          {
            id: 'F1',
            is_huddle_canvas: true,
            created: start,
            huddle_transcript_file_id: 'F2',
            title: 'secret',
          },
        ],
        paging: { page: 1, pages: 2 },
      },
    }))
    expect(
      await listHuddles(call, subject, {
        oldest: start * 1000,
        latest: (start + 1) * 1000,
        page: 1,
      }),
    ).toEqual({
      status: 'ok',
      value: {
        candidates: [{ canvasId: 'F1', transcriptId: 'F2', createdAt: start * 1000 }],
        nextPage: 2,
      },
    })
    expect(await listHuddles(call, subject, { oldest: 0, latest: 32 * 86400000, page: 1 })).toEqual(
      { status: 'permanent', code: 'payload_invalid' },
    )
  })
})

describe('huddle proof and read', () => {
  it.each(['im', 'mpim', 'channel'] as const)(
    'proves a completed %s before asking for text',
    async (kind) => {
      const f = fixture(kind)
      if (kind === 'im') delete f.conversation.context_team_id
      const proof = {
        teamId: subject.teamId,
        canvasId: 'F1',
        transcriptId: 'F2',
        channelId: f.channel,
        conversation: kind,
        startedAt: start * 1000,
        endedAt: (start + 300) * 1000,
        participantIds: ['U1', 'U2'],
      }
      expect(await inspectHuddle(f.call, subject, input)).toEqual({ status: 'ok', value: proof })
      expect(textCalls(f.call)).toHaveLength(0)
      expect(await readHuddle(f.call, subject, input, proof)).toEqual({
        status: 'ok',
        value: {
          ...proof,
          title: 'Meetingtitle',
          lines: [
            { userId: 'U1', text: 'helloworld' },
            { userId: 'U2', text: 'hi' },
          ],
        },
      })
      expect(textCalls(f.call)).toHaveLength(1)
    },
  )

  it.each([
    undefined,
    { teamId: 'T2' },
    { canvasId: 'F3' },
    { transcriptId: 'F4' },
    { channelId: 'D2' },
    { startedAt: (start + 120) * 1000 },
    { endedAt: (start + 299) * 1000 },
    { endedAt: undefined as never },
    { participantIds: ['U2', 'U2'] },
  ])('does not request text without exact approval: %j', async (change) => {
    const f = fixture()
    expect(
      await readHuddle(
        f.call,
        subject,
        input,
        change ? { ...approval, ...change } : (undefined as never),
      ),
    ).toEqual(none)
    expect(textCalls(f.call)).toHaveLength(0)
  })

  it('uses direct file attendance only with actual huddle start and end', async () => {
    const f = fixture()
    f.metadata.huddle_participant_ids = ['U2', 'U1']
    f.metadata.huddle_date_start = start
    f.metadata.huddle_date_end = start + 300
    f.metadata.huddle_transcription = { channel_id: 'D1', date_start: start + 120 }
    Object.assign(f.transcript, f.metadata, {
      huddle_transcription: {
        channel_id: 'D1',
        date_start: start + 120,
        lines: [{ user_id: 'U1', contents: 'ok' }],
      },
    })
    f.transcript.huddle_participant_ids = ['U1', 'U2']
    expect(
      await readHuddle(f.call, subject, input, { ...approval, participantIds: ['U2', 'U1'] }),
    ).toMatchObject({
      status: 'ok',
      value: { startedAt: start * 1000, participantIds: ['U1', 'U2'] },
    })
    expect(f.call.mock.calls.filter(([method]) => method === 'conversations.history')).toHaveLength(
      0,
    )
  })

  describe.each(['file metadata', 'completed room'] as const)('call end from %s', (source) => {
    const nine = Date.UTC(2026, 0, 5, 9) / 1000
    const minutes = (count: number) => nine + count * 60

    // The call runs from 09:00 to 10:00, is transcribed from 09:09 and goes quiet after 09:45.
    function hourCall() {
      const f = fixture()
      const ts = `${nine}.123456`
      f.canvas.shares = { private: { D1: [{ thread_ts: ts }] } }
      f.message.ts = ts
      Object.assign(f.room, {
        date_start: nine,
        date_end: minutes(60),
        thread_root_ts: ts,
        canvas_thread_ts: ts,
      })
      const bounds = source === 'completed room' ? f.room : f.canvas
      if (source === 'file metadata') {
        f.history.messages = []
        Object.assign(f.canvas, {
          huddle_date_start: nine,
          huddle_date_end: minutes(60),
          huddle_participant_ids: ['U1', 'U2'],
        })
      }
      const recording = { channel_id: 'D1', date_start: minutes(9) }
      f.metadata.huddle_transcription = recording
      f.transcript.huddle_transcription = {
        ...recording,
        lines: [{ user_id: 'U1', contents: 'last words', date_start: minutes(45) }],
      }
      const endKey = source === 'completed room' ? 'date_end' : 'huddle_date_end'
      return { f, bounds, endKey }
    }

    async function proofOf(f: ReturnType<typeof fixture>) {
      const inspected = await inspectHuddle(f.call, subject, input)
      if (inspected.status !== 'ok' || !inspected.value) throw new Error('missing proof')
      return inspected.value
    }

    it('is the same in the proof and the document', async () => {
      const { f } = hourCall()
      const interval = { startedAt: nine * 1000, endedAt: Date.UTC(2026, 0, 5, 10) }
      const proof = await proofOf(f)
      expect(proof).toMatchObject(interval)
      expect(await readHuddle(f.call, subject, input, proof)).toMatchObject({
        status: 'ok',
        value: interval,
      })
    })

    it.each([
      ['missing', undefined],
      ['malformed', '1767607200'],
      ['before the start', minutes(-1)],
      ['before transcription started', minutes(8)],
    ])('gives no proof when the end is %s', async (_label, end) => {
      const { f, bounds, endKey } = hourCall()
      bounds[endKey] = end
      expect(await inspectHuddle(f.call, subject, input)).toEqual(none)
    })

    it('gives no proof when the transcript file records another end', async () => {
      const { f } = hourCall()
      f.metadata.huddle_date_end = minutes(59)
      expect(await inspectHuddle(f.call, subject, input)).toEqual(none)
    })

    it('requests no text when the end changed since approval', async () => {
      const { f, bounds, endKey } = hourCall()
      const proof = await proofOf(f)
      bounds[endKey] = minutes(61)
      expect(await readHuddle(f.call, subject, input, proof)).toEqual(none)
      expect(textCalls(f.call)).toHaveLength(0)
      expect(await proofOf(f)).toMatchObject({ endedAt: minutes(61) * 1000 })
    })
  })

  it('requires the linked room to prove the team when DM and files omit it', async () => {
    const f = fixture()
    delete f.conversation.context_team_id
    Object.assign(f.metadata, {
      huddle_participant_ids: ['U2', 'U1'],
      huddle_date_start: start,
      huddle_date_end: start + 300,
      huddle_transcription: { channel_id: 'D1' },
    })
    expect(await inspectHuddle(f.call, subject, input)).toMatchObject({ value: approval })
    f.message.team = 'T999'
    expect(await readHuddle(f.call, subject, input, approval)).toEqual(none)
    expect(textCalls(f.call)).toHaveLength(0)
  })

  it.each(['incomplete', 'other room', 'unrelated', 'hidden', 'no root', 'mixed roots'] as const)(
    'resolves all candidate conversations: %s',
    async (scenario) => {
      const f = fixture()
      f.metadata.huddle_transcription = { date_start: start + 120 }
      const second: { thread_ts?: string }[] = scenario === 'no root' ? [{}] : [{ thread_ts: root }]
      if (scenario === 'mixed roots') second.push({})
      f.canvas.shares = { private: { D1: [{ thread_ts: root }], D2: second } }
      const room = {
        ...f.room,
        channels: ['D2'],
        participant_history: ['U3', 'U4'],
        attached_file_ids: scenario === 'other room' ? ['F1'] : ['F9'],
      }
      const messages =
        scenario === 'hidden' || scenario === 'no root'
          ? []
          : [{ ...f.message, channel: 'D2', room }]
      const base = f.call.getMockImplementation()
      if (!base) throw new Error('missing fixture')
      f.call.mockImplementation(async (method, form) => {
        if (form.channel !== 'D2') return base(method, form)
        if (method === 'conversations.info')
          return { status: 'ok', value: { channel: { ...f.conversation, id: 'D2' } } }
        return { status: 'ok', value: { has_more: scenario === 'incomplete', messages } }
      })
      await readHuddle(f.call, subject, input, approval)
      expect(textCalls(f.call)).toHaveLength(scenario === 'unrelated' ? 1 : 0)
    },
  )

  it.each([true, false])(
    'distinguishes a resolved ordinary thread, share first: %s',
    async (first) => {
      const f = fixture()
      const ts = '1700000100.123456'
      const share: Record<string, unknown> = {
        type: 'message',
        ts,
        team: subject.teamId,
        channel: 'D1',
      }
      const threads = first ? [ts, root] : [root, ts]
      f.canvas.shares = { private: { D1: threads.map((thread_ts) => ({ thread_ts })) } }
      f.history.messages = [f.message, share]
      expect(await readHuddle(f.call, subject, input, approval)).toEqual(none)
      f.metadata.huddle_transcription = { channel_id: 'D1', date_start: start + 120 }
      share.hidden = true
      expect(await readHuddle(f.call, subject, input, approval)).toEqual(none)
      delete share.hidden
      share.team = 'T999'
      expect(await readHuddle(f.call, subject, input, approval)).toEqual(none)
      delete share.team
      share.thread_ts = root
      expect(await readHuddle(f.call, subject, input, approval)).toEqual(none)
      share.thread_ts = ts
      delete f.conversation.context_team_id
      expect(await readHuddle(f.call, subject, input, approval)).toEqual(none)
      expect(textCalls(f.call)).toHaveLength(0)
      share.team = subject.teamId
      expect(await readHuddle(f.call, subject, input, approval)).toMatchObject({ value: approval })
      delete share.team
      f.conversation.context_team_id = subject.teamId
      expect(await readHuddle(f.call, subject, input, approval)).toMatchObject({ value: approval })
      delete f.conversation.context_team_id
      f.canvas.team_id = subject.teamId
      expect(await readHuddle(f.call, subject, input, approval)).toMatchObject({ value: approval })
      expect(textCalls(f.call)).toHaveLength(3)
    },
  )

  it('still accepts a positive room match in the declared conversation without a share root', async () => {
    const f = fixture()
    f.metadata.huddle_transcription = { channel_id: 'D1', date_start: start }
    delete f.canvas.shares
    expect(await inspectHuddle(f.call, subject, input)).toMatchObject({ value: approval })
  })

  it('requires room proof if a file roster has no explicit huddle start', async () => {
    const f = fixture()
    f.metadata.huddle_participant_ids = ['U1', 'U2']
    f.metadata.huddle_date_end = start + 300
    f.metadata.huddle_transcription = { channel_id: 'D1', date_start: start + 120 }
    f.room.attached_file_ids = ['F9']
    expect(await inspectHuddle(f.call, subject, input)).toEqual(none)
    expect(textCalls(f.call)).toHaveLength(0)
  })

  it('uses a public share as a locator, not proof by itself', async () => {
    const f = fixture()
    f.canvas.shares = { public: { D1: [{ thread_ts: root }] } }
    expect(await inspectHuddle(f.call, subject, input)).toMatchObject({
      status: 'ok',
      value: { channelId: 'D1', startedAt: start * 1000 },
    })
    f.room.attached_file_ids = []
    expect(await inspectHuddle(f.call, subject, input)).toEqual(none)
  })

  it('refuses ambiguous linked rooms and incomplete later root results', async () => {
    const f = fixture()
    const other = '1700000100.123456'
    f.canvas.shares = { private: { D1: [{ thread_ts: root }, { thread_ts: other }] } }
    const base = f.call.getMockImplementation()
    f.call.mockImplementation(async (method, form) => {
      if (method === 'conversations.history' && form.oldest === '1700000099.123456')
        return {
          status: 'ok',
          value: {
            has_more: false,
            messages: [
              {
                ...f.message,
                ts: other,
                room: {
                  ...f.room,
                  date_start: start + 100,
                  thread_root_ts: other,
                  canvas_thread_ts: other,
                },
              },
            ],
          },
        }
      if (!base) throw new Error('missing fixture')
      return base(method, form)
    })
    expect(await inspectHuddle(f.call, subject, input)).toEqual(none)
    f.call.mockImplementation(async (method, form) => {
      if (method === 'conversations.history' && form.oldest === '1700000099.123456')
        return { status: 'ok', value: { has_more: true, messages: [] } }
      if (!base) throw new Error('missing fixture')
      return base(method, form)
    })
    expect(await inspectHuddle(f.call, subject, input)).toEqual(none)
    expect(textCalls(f.call)).toHaveLength(0)
  })

  it('rejects too many locator roots before reading history', async () => {
    const f = fixture()
    f.canvas.shares = {
      private: {
        D1: ['1700000000.1', '1700000001.1', '1700000002.1', '1700000003.1'].map((thread_ts) => ({
          thread_ts,
        })),
      },
    }
    expect(await inspectHuddle(f.call, subject, input)).toEqual(none)
    expect(f.call.mock.calls.filter(([method]) => method === 'conversations.history')).toHaveLength(
      0,
    )
  })

  it.each([
    [
      'wrong transcript link',
      (f: ReturnType<typeof fixture>) => {
        f.canvas.huddle_transcript_file_id = 'F3'
      },
    ],
    [
      'wrong file team',
      (f: ReturnType<typeof fixture>) => {
        f.metadata.team_id = 'T999'
      },
    ],
    [
      'wrong room team',
      (f: ReturnType<typeof fixture>) => {
        f.message.team = 'T999'
      },
    ],
    [
      'wrong room channel',
      (f: ReturnType<typeof fixture>) => {
        f.room.channels = ['C1']
      },
    ],
    [
      'wrong message channel',
      (f: ReturnType<typeof fixture>) => {
        f.message.channel = 'C1'
      },
    ],
    [
      'wrong conversation team',
      (f: ReturnType<typeof fixture>) => {
        f.conversation.team_id = 'T999'
      },
    ],
    [
      'wrong conversation type',
      (f: ReturnType<typeof fixture>) => {
        f.conversation.is_channel = true
      },
    ],
    [
      'unapproved channel',
      (f: ReturnType<typeof fixture>) => {
        f.canvas.shares = { public: { C2: [{ thread_ts: root }] } }
        f.conversation.id = 'C2'
        f.conversation.is_im = false
        f.conversation.is_channel = true
      },
    ],
    [
      'mpim without workspace proof',
      (f: ReturnType<typeof fixture>) => {
        f.conversation.is_im = false
        f.conversation.is_mpim = true
        delete f.conversation.context_team_id
      },
    ],
    [
      'unlinked canvas',
      (f: ReturnType<typeof fixture>) => {
        f.room.attached_file_ids = ['F9']
      },
    ],
    [
      'unlinked root',
      (f: ReturnType<typeof fixture>) => {
        f.room.canvas_thread_ts = '1700000001.1'
      },
    ],
    [
      'ongoing room',
      (f: ReturnType<typeof fixture>) => {
        f.room.has_ended = false
      },
    ],
    [
      'duplicate participants',
      (f: ReturnType<typeof fixture>) => {
        f.room.participant_history = ['U1', 'U1']
      },
    ],
    [
      'current members are not attendance',
      (f: ReturnType<typeof fixture>) => {
        delete f.room.participant_history
        f.room.participants = ['U1', 'U2']
      },
    ],
    [
      'conflicting file rosters',
      (f: ReturnType<typeof fixture>) => {
        f.canvas.huddle_participant_ids = ['U1']
        f.metadata.huddle_participant_ids = ['U1', 'U2']
      },
    ],
    [
      'subject absent',
      (f: ReturnType<typeof fixture>) => {
        f.room.participant_history = ['U2']
      },
    ],
    [
      'incomplete history',
      (f: ReturnType<typeof fixture>) => {
        f.history.has_more = true
      },
    ],
    [
      'history cursor',
      (f: ReturnType<typeof fixture>) => {
        f.history.response_metadata = { next_cursor: 'more' }
      },
    ],
    [
      'duplicate room',
      (f: ReturnType<typeof fixture>) => {
        f.history.messages = [f.message, f.message]
      },
    ],
    [
      'file and room roster disagree',
      (f: ReturnType<typeof fixture>) => {
        f.metadata.huddle_participant_ids = ['U1']
      },
    ],
    [
      'file and room start disagree',
      (f: ReturnType<typeof fixture>) => {
        f.metadata.huddle_date_start = start + 1
      },
    ],
    [
      'file and room end disagree',
      (f: ReturnType<typeof fixture>) => {
        f.metadata.huddle_date_end = start + 301
      },
    ],
    [
      'no candidate root',
      (f: ReturnType<typeof fixture>) => {
        delete f.canvas.shares
      },
    ],
  ])('refuses %s before requesting text', async (_label, mutate) => {
    const f = fixture()
    mutate(f)
    expect(await readHuddle(f.call, subject, input, approval)).toEqual(none)
    expect(textCalls(f.call)).toHaveLength(0)
  })

  it.each([
    [
      'unexpected speaker',
      (f: ReturnType<typeof fixture>) => {
        ;(f.transcript.huddle_transcription as Record<string, unknown>).lines = [
          { user_id: 'U3', contents: 'secret' },
        ]
      },
    ],
    [
      'changed channel',
      (f: ReturnType<typeof fixture>) => {
        ;(f.transcript.huddle_transcription as Record<string, unknown>).channel_id = 'D2'
      },
    ],
    [
      'recording starts before room',
      (f: ReturnType<typeof fixture>) => {
        ;(f.transcript.huddle_transcription as Record<string, unknown>).date_start = start - 1
      },
    ],
    [
      'recording starts after room',
      (f: ReturnType<typeof fixture>) => {
        ;(f.transcript.huddle_transcription as Record<string, unknown>).date_start = start + 301
      },
    ],
    [
      'recording end differs from room',
      (f: ReturnType<typeof fixture>) => {
        ;(f.transcript.huddle_transcription as Record<string, unknown>).date_end = start + 299
      },
    ],
    [
      'missing recording start',
      (f: ReturnType<typeof fixture>) => {
        delete (f.transcript.huddle_transcription as Record<string, unknown>).date_start
      },
    ],
    [
      'changed huddle start',
      (f: ReturnType<typeof fixture>) => {
        f.transcript.huddle_date_start = start + 1
      },
    ],
    [
      'changed end',
      (f: ReturnType<typeof fixture>) => {
        f.transcript.huddle_date_end = start + 1
      },
    ],
    [
      'changed roster',
      (f: ReturnType<typeof fixture>) => {
        f.transcript.huddle_participant_ids = ['U1']
      },
    ],
    [
      'wrong team',
      (f: ReturnType<typeof fixture>) => {
        f.transcript.team_id = 'T999'
      },
    ],
    [
      'missing lines',
      (f: ReturnType<typeof fixture>) => {
        delete (f.transcript.huddle_transcription as Record<string, unknown>).lines
      },
    ],
    [
      'oversized text',
      (f: ReturnType<typeof fixture>) => {
        ;(f.transcript.huddle_transcription as Record<string, unknown>).lines = [
          { user_id: 'U1', contents: 'x'.repeat(1_000_001) },
        ]
      },
    ],
  ])('refuses %s after authorization without returning content', async (_label, mutate) => {
    const f = fixture()
    mutate(f)
    expect(await readHuddle(f.call, subject, input, approval)).toEqual(none)
    expect(textCalls(f.call)).toHaveLength(1)
  })

  it('accepts an unidentified line without treating it as attendance', async () => {
    const f = fixture()
    ;(f.transcript.huddle_transcription as Record<string, unknown>).lines = [
      { user_id: null, contents: 'unidentified' },
    ]
    expect(await readHuddle(f.call, subject, input, approval)).toMatchObject({
      status: 'ok',
      value: { participantIds: ['U1', 'U2'], lines: [{ userId: null, text: 'unidentified' }] },
    })
    delete f.room.participant_history
    expect(await readHuddle(f.call, subject, input, approval)).toEqual(none)
  })

  it('propagates a failure in a later root without approving or reading text', async () => {
    const f = fixture()
    f.canvas.shares = { private: { D1: [{ thread_ts: root }, { thread_ts: '1700000100.123456' }] } }
    const base = f.call.getMockImplementation()
    f.call.mockImplementation(async (method, form) => {
      if (method === 'conversations.history' && form.oldest === '1700000099.123456')
        return { status: 'retryable', code: 'rate_limited' }
      if (!base) throw new Error('missing fixture')
      return base(method, form)
    })
    expect(await readHuddle(f.call, subject, input, approval)).toEqual({
      status: 'retryable',
      code: 'rate_limited',
    })
    expect(textCalls(f.call)).toHaveLength(0)
  })

  it('rejects changed recording metadata after approval', async () => {
    const f = fixture()
    f.metadata.huddle_transcription = { channel_id: 'D1', date_start: start + 121 }
    expect(await readHuddle(f.call, subject, input, approval)).toEqual(none)
    expect(textCalls(f.call)).toHaveLength(1)
  })

  it('rechecks the room after approval, including silent participants', async () => {
    const f = fixture()
    const inspected = await inspectHuddle(f.call, subject, input)
    if (inspected.status !== 'ok' || !inspected.value) throw new Error('missing proof')
    f.room.participant_history = ['U1', 'U2', 'U3']
    expect(await readHuddle(f.call, subject, input, inspected.value)).toEqual(none)
    expect(textCalls(f.call)).toHaveLength(0)
  })

  describe('with every accessible channel accepted', () => {
    const everyChannel: HuddleRead = { ...input, approvedChannelIds: 'all_accessible' }
    const channelApproval = { ...approval, channelId: 'C1' }

    it.each([
      ['public', 'C7', { is_channel: true, is_private: false }],
      ['private', 'C8', { is_channel: true, is_private: true }],
      ['private group', 'G9', { is_channel: false, is_group: true, is_private: true }],
    ])('reads a %s channel that no list names', async (_label, channel, flags) => {
      const f = fixture('channel', channel)
      Object.assign(f.conversation, flags)
      const proof = { ...approval, channelId: channel, conversation: 'channel' }
      expect(await inspectHuddle(f.call, subject, everyChannel)).toEqual({
        status: 'ok',
        value: proof,
      })
      expect(textCalls(f.call)).toHaveLength(0)
      for (const approvedChannelIds of [[], ['C1']]) {
        const listed = { ...input, approvedChannelIds }
        expect(await inspectHuddle(f.call, subject, listed)).toEqual(none)
        expect(await readHuddle(f.call, subject, listed, proof)).toEqual(none)
      }
      expect(textCalls(f.call)).toHaveLength(0)
      expect(await readHuddle(f.call, subject, everyChannel, proof)).toMatchObject({
        status: 'ok',
        value: proof,
      })
    })

    it.each(['im', 'mpim'] as const)('leaves %s acceptance unchanged', async (kind) => {
      const f = fixture(kind)
      const listed = await inspectHuddle(f.call, subject, { ...input, approvedChannelIds: [] })
      expect(listed).toMatchObject({ value: { conversation: kind } })
      expect(await inspectHuddle(f.call, subject, everyChannel)).toEqual(listed)
    })

    it.each([
      undefined,
      null,
      true,
      {},
      '',
      '*',
      'C1',
      'ALL_ACCESSIBLE',
      ['*'],
      ['all_accessible'],
      ['C1', 'all_accessible'],
    ])('refuses the policy value %j before any request', async (value) => {
      const f = fixture('channel')
      const invalid = { ...input, approvedChannelIds: value as never }
      const refused = { status: 'permanent', code: 'payload_invalid' }
      expect(await inspectHuddle(f.call, subject, invalid)).toEqual(refused)
      expect(await readHuddle(f.call, subject, invalid, channelApproval)).toEqual(refused)
      expect(f.call).not.toHaveBeenCalled()
    })

    it.each<[string, (f: ReturnType<typeof fixture>) => void]>([
      ['another conversation', (f) => Object.assign(f.conversation, { id: 'C2' })],
      ['another workspace', (f) => Object.assign(f.conversation, { context_team_id: 'T999' })],
      ['a contradictory workspace', (f) => Object.assign(f.conversation, { team_id: 'T999' })],
      ['no workspace', (f) => Object.assign(f.conversation, { context_team_id: null })],
      ['a channel also marked DM', (f) => Object.assign(f.conversation, { is_im: true })],
      ['a channel also marked group DM', (f) => Object.assign(f.conversation, { is_mpim: true })],
      ['no conversation type', (f) => Object.assign(f.conversation, { is_channel: false })],
      ['a truthy channel marker', (f) => Object.assign(f.conversation, { is_channel: 'true' })],
      ['a file of another workspace', (f) => Object.assign(f.metadata, { team_id: 'T999' })],
      ['a room of another workspace', (f) => Object.assign(f.message, { team: 'T999' })],
      ['a room of another channel', (f) => Object.assign(f.room, { channels: ['C2'] })],
      ['a share of another channel', (f) => Object.assign(f.message, { channel: 'C2' })],
      ['an unlinked canvas', (f) => Object.assign(f.room, { attached_file_ids: ['F9'] })],
      ['an ongoing room', (f) => Object.assign(f.room, { has_ended: false })],
      ['an absent subject', (f) => Object.assign(f.room, { participant_history: ['U2'] })],
    ])('still refuses %s', async (_label, mutate) => {
      const f = fixture('channel')
      mutate(f)
      expect(await inspectHuddle(f.call, subject, everyChannel)).toEqual(none)
      expect(await readHuddle(f.call, subject, everyChannel, channelApproval)).toEqual(none)
      expect(textCalls(f.call)).toHaveLength(0)
    })

    it('refuses a canvas proven in two accessible channels', async () => {
      const f = fixture('channel')
      f.canvas.shares = {
        private: { C1: [{ thread_ts: root }] },
        public: { C2: [{ thread_ts: root }] },
      }
      const base = f.call.getMockImplementation()
      if (!base) throw new Error('missing fixture')
      f.call.mockImplementation(async (method, form) => {
        if (form.channel !== 'C2') return base(method, form)
        if (method === 'conversations.info')
          return { status: 'ok', value: { channel: { ...f.conversation, id: 'C2' } } }
        const room = { ...f.room, channels: ['C2'] }
        const messages = [{ ...f.message, channel: 'C2', room }]
        return { status: 'ok', value: { has_more: false, messages } }
      })
      expect(await inspectHuddle(f.call, subject, everyChannel)).toEqual(none)
      expect(await readHuddle(f.call, subject, everyChannel, channelApproval)).toEqual(none)
      expect(textCalls(f.call)).toHaveLength(0)
    })

    it.each(['conversations.info', 'conversations.history'] as const)(
      'reads no text when %s access is withdrawn after inspection',
      async (withdrawn) => {
        const f = fixture('channel')
        const inspected = await inspectHuddle(f.call, subject, everyChannel)
        if (inspected.status !== 'ok' || !inspected.value) throw new Error('missing proof')
        const denied = { status: 'permanent', code: 'destination_invalid' } as const
        const base = f.call.getMockImplementation()
        if (!base) throw new Error('missing fixture')
        f.call.mockImplementation(async (method, form) =>
          method === withdrawn ? denied : base(method, form),
        )
        expect(await inspectHuddle(f.call, subject, everyChannel)).toEqual(denied)
        expect(await readHuddle(f.call, subject, everyChannel, inspected.value)).toEqual(denied)
        expect(textCalls(f.call)).toHaveLength(0)
      },
    )

    it.each([
      ['roster', { participant_history: ['U1', 'U2', 'U3'] }],
      ['end', { date_end: start + 301 }],
    ])('reads no text when the %s changes after inspection', async (_label, change) => {
      const f = fixture('channel')
      const inspected = await inspectHuddle(f.call, subject, everyChannel)
      if (inspected.status !== 'ok' || !inspected.value) throw new Error('missing proof')
      Object.assign(f.room, change)
      expect(await readHuddle(f.call, subject, everyChannel, inspected.value)).toEqual(none)
      expect(textCalls(f.call)).toHaveLength(0)
    })

    it('does not carry an approval over to another accessible channel', async () => {
      const f = fixture('channel', 'C2')
      expect(await readHuddle(f.call, subject, everyChannel, channelApproval)).toEqual(none)
      expect(textCalls(f.call)).toHaveLength(0)
    })
  })

  it('propagates provider failures and validates inputs before calls', async () => {
    const f = fixture()
    expect(await inspectHuddle(f.call, subject, { ...input, canvasId: 'F1/escape' })).toEqual({
      status: 'permanent',
      code: 'payload_invalid',
    })
    expect(f.call).not.toHaveBeenCalled()
    f.call.mockResolvedValueOnce({ status: 'retryable', code: 'provider_unavailable' })
    expect(await readHuddle(f.call, subject, input, approval)).toEqual({
      status: 'retryable',
      code: 'provider_unavailable',
    })
    expect(textCalls(f.call)).toHaveLength(0)
  })
})
