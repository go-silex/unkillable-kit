import type { HuddleDocument, HuddleProof, HuddleRead, HuddleSubject } from './types'
import { agree, channelId, fileId, type ObjectValue, record, seconds, userId } from './values'

const MAX_LINES = 10_000
const MAX_TEXT = 1_000_000

type Line = HuddleDocument['lines'][number]
export type Timing = {
  start: number | null
  canvasStart: unknown
  transcriptStart: unknown
  canvasEnd: unknown
  transcriptEnd: unknown
}
export type Attendance = { participants: string[]; huddleStart: number; huddleEnd: number }
export type Context = {
  canvas: ObjectValue
  transcript: ObjectValue
  channel: string
  timing: Timing
  lines: Line[] | null
}

function clean(value: string): string {
  let result = ''
  for (const char of value) {
    const code = char.charCodeAt(0)
    if ((code >= 32 && code !== 127) || code === 9 || code === 10 || code === 13) result += char
  }
  return result
}

export function validRead(input: HuddleRead): boolean {
  return (
    fileId(input.canvasId) &&
    fileId(input.transcriptId) &&
    input.canvasId !== input.transcriptId &&
    (input.approvedChannelIds === 'all_accessible' ||
      (Array.isArray(input.approvedChannelIds) &&
        input.approvedChannelIds.length <= 1000 &&
        input.approvedChannelIds.every(channelId)))
  )
}

export function validCanvas(
  canvas: ObjectValue | null,
  input: HuddleRead,
  subject: HuddleSubject,
): canvas is ObjectValue {
  return (
    !!canvas &&
    canvas.id === input.canvasId &&
    canvas.is_huddle_canvas === true &&
    canvas.huddle_transcript_file_id === input.transcriptId &&
    (canvas.team_id == null || canvas.team_id === subject.teamId)
  )
}

export function validTranscript(
  transcript: ObjectValue | null,
  input: HuddleRead,
  subject: HuddleSubject,
): transcript is ObjectValue {
  return (
    !!transcript &&
    transcript.id === input.transcriptId &&
    transcript.filetype === 'huddle_transcript' &&
    (transcript.team_id == null || transcript.team_id === subject.teamId)
  )
}

function validTime(value: unknown): boolean {
  return value == null || seconds(value) !== null
}

function timingFrom(
  canvas: ObjectValue,
  transcript: ObjectValue,
  data: ObjectValue | null,
): Timing | null {
  const start = seconds(data?.date_start)
  const canvasStart = canvas.huddle_date_start
  const transcriptStart = transcript.huddle_date_start
  const canvasEnd = canvas.huddle_date_end
  const transcriptEnd = transcript.huddle_date_end
  const actualStart = seconds(canvasStart) ?? seconds(transcriptStart)
  const actualEnd = seconds(canvasEnd) ?? seconds(transcriptEnd)
  if (
    !(
      [
        canvasStart,
        transcriptStart,
        canvasEnd,
        transcriptEnd,
        data?.date_start,
        data?.date_end,
      ].every(validTime) &&
      agree(canvasStart, transcriptStart) &&
      agree(canvasEnd, transcriptEnd)
    ) ||
    (actualStart !== null && actualEnd !== null && actualStart > actualEnd) ||
    (start !== null && actualStart !== null && actualStart > start) ||
    (start !== null && actualEnd !== null && actualEnd < start) ||
    !agree(data?.date_end, actualEnd) ||
    (start !== null && (seconds(data?.date_end) ?? start) < start)
  )
    return null
  return { start, canvasStart, transcriptStart, canvasEnd, transcriptEnd }
}

function transcriptLines(value: unknown): Line[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_LINES) return null
  const lines: Line[] = []
  let total = 0
  for (const raw of value) {
    const line = record(raw)
    if (
      !line ||
      typeof line.contents !== 'string' ||
      (line.user_id != null && line.user_id !== '' && !userId(line.user_id))
    )
      return null
    total += line.contents.length
    if (total > MAX_TEXT) return null
    lines.push({
      userId: line.user_id ? (line.user_id as string) : null,
      text: clean(line.contents),
    })
  }
  return lines
}

export function contextFrom(
  canvas: ObjectValue,
  transcript: ObjectValue,
  channel: string,
  withLines = false,
): Context | null {
  const rawData = transcript.huddle_transcription
  const data = record(rawData)
  if (rawData != null && !data) return null
  if (data?.channel_id != null && data.channel_id !== channel) return null
  const timing = timingFrom(canvas, transcript, data)
  const lines = withLines ? transcriptLines(data?.lines) : null
  if (!timing || (withLines && !lines)) return null
  return { canvas, transcript, channel, timing, lines }
}

export function conversationKind(
  conversation: ObjectValue | null,
  context: Context,
  subject: HuddleSubject,
  input: HuddleRead,
): HuddleDocument['conversation'] | null {
  if (
    !conversation ||
    conversation.id !== context.channel ||
    !agree(conversation.context_team_id, subject.teamId) ||
    !agree(conversation.team_id, subject.teamId)
  )
    return null
  const isChannel = conversation.is_channel === true || conversation.is_group === true
  if (conversation.is_im === true && conversation.is_mpim !== true && !isChannel) return 'im'
  if ((conversation.context_team_id ?? conversation.team_id) !== subject.teamId) return null
  if (conversation.is_mpim === true && conversation.is_im !== true && !isChannel) return 'mpim'
  if (
    conversation.is_im !== true &&
    conversation.is_mpim !== true &&
    isChannel &&
    (input.approvedChannelIds === 'all_accessible' ||
      input.approvedChannelIds.includes(context.channel))
  )
    return 'channel'
  return null
}

export function proofFrom(
  context: Context,
  attendance: Attendance | null,
  kind: HuddleDocument['conversation'],
  subject: HuddleSubject,
  input: HuddleRead,
): HuddleProof | null {
  if (!attendance?.participants.includes(subject.slackUserId)) return null
  return {
    teamId: subject.teamId,
    canvasId: input.canvasId,
    transcriptId: input.transcriptId,
    channelId: context.channel,
    conversation: kind,
    startedAt: attendance.huddleStart * 1000,
    endedAt: attendance.huddleEnd * 1000,
    participantIds: attendance.participants,
  }
}

export function documentFrom(context: Context, proof: HuddleProof): HuddleDocument | null {
  if (
    !context.lines ||
    context.lines.some(
      (line) => line.userId !== null && !proof.participantIds.includes(line.userId),
    )
  )
    return null
  const title =
    typeof context.canvas.title === 'string' && context.canvas.title.length <= 1000
      ? clean(context.canvas.title)
      : ''
  return { ...proof, title, lines: context.lines }
}
