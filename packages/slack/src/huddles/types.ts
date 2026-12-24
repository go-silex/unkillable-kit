import type { SlackInstallationRef, SlackKeyring, SlackOutcome } from '../types'

export type HuddleSubject = SlackInstallationRef &
  Readonly<{
    teamId: string
    userId: string
    slackUserId: string
    membershipId: string
    consentId: string
  }>
export type HuddleGrant = HuddleSubject & Readonly<{ ciphertext: string }>
export type HuddleCandidate = Readonly<{
  canvasId: string
  transcriptId: string | null
  createdAt: number
}>
export type HuddlePage = Readonly<{
  candidates: readonly HuddleCandidate[]
  nextPage: number | null
}>
export type HuddleDocument = Readonly<{
  teamId: string
  canvasId: string
  transcriptId: string
  channelId: string
  conversation: 'im' | 'mpim' | 'channel'
  /** Start of the call, in Unix milliseconds. Transcription can start later. */
  startedAt: number
  /** End of the call, in Unix milliseconds. Never derived from transcript lines. */
  endedAt: number
  title: string
  participantIds: readonly string[]
  lines: readonly Readonly<{ userId: string | null; text: string }>[]
}>
export type HuddleProof = Omit<HuddleDocument, 'title' | 'lines'>
export type HuddleApproval = Omit<HuddleProof, 'conversation'>
export type HuddleWindow = Readonly<{
  oldest: number
  latest: number
  page: number
  signal?: AbortSignal
}>
export type HuddleRead = Readonly<{
  canvasId: string
  transcriptId: string
  approvedChannelIds: readonly string[]
  signal?: AbortSignal
}>
export type HuddleCall = (
  method:
    | 'auth.test'
    | 'files.list'
    | 'files.info'
    | 'conversations.history'
    | 'conversations.info',
  form: Readonly<Record<string, string>>,
) => Promise<SlackOutcome<Readonly<Record<string, unknown>>>>

export type SlackHuddles = Readonly<{
  authorize(input: Readonly<{ state: string; teamId: string }>): string
  connect(subject: HuddleSubject, code: string): Promise<SlackOutcome<HuddleGrant>>
  revoke(grant: HuddleGrant): Promise<SlackOutcome<true>>
  list(grant: HuddleGrant, window: HuddleWindow): Promise<SlackOutcome<HuddlePage>>
  verify(grant: HuddleGrant, signal?: AbortSignal): Promise<SlackOutcome<true>>
  inspect(grant: HuddleGrant, input: HuddleRead): Promise<SlackOutcome<HuddleProof | null>>
  read(
    grant: HuddleGrant,
    input: HuddleRead,
    approval: HuddleApproval,
  ): Promise<SlackOutcome<HuddleDocument | null>>
}>
export type SlackHuddlesOptions = Readonly<{
  clientId: string
  clientSecret: string
  expectedAppId: string
  redirectUri: string
  deploymentId: string
  crypto: Crypto
  keyring: SlackKeyring
  fetch: typeof fetch
  isActive(subject: HuddleSubject): Promise<boolean>
}>
