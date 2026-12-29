import type { KitD1Database } from '@kit/db'
import * as z from 'zod'

const id = z.string().min(1).max(256)
export const actorSchema = z.object({
  orgId: id,
  userId: id,
  sessionId: z.string().min(1).max(1024),
})
/** `sessionId` is read server side from Better Auth; `userId` is that session's User. */
export type SlackSessionActor = Readonly<z.infer<typeof actorSchema>>

export const purposeSchema = z.enum(['installation', 'user_link'])
export type SlackAuthorizationPurpose = z.infer<typeof purposeSchema>

/** Exactly `code` or `error` beside `state`. */
export const callbackSchema = z.union([
  z.strictObject({ state: z.string().max(64), code: z.string().regex(/^[!-~]{1,512}$/) }),
  z.strictObject({ state: z.string().max(64), error: z.string().min(1).max(128) }),
])
export type SlackCallback = Readonly<z.infer<typeof callbackSchema>>

/** The App User as received: server-side IDs only; the email is a claim of the App. */
export const userInput = z.strictObject({
  id: z.string().min(1).max(256),
  email: z.string().nullable(),
  emailVerified: z.boolean(),
})
export type SlackUser = Readonly<z.infer<typeof userInput>>

/** Slack event types: letters, digits, underscore, hyphen. No prose and no period. */
const EVENT_TYPE = /^[A-Za-z0-9_-]{1,64}$/
/** Opaque correlation id. The same alphabet, so the field cannot carry message text. */
const OPAQUE_ID = /^[A-Za-z0-9_-]{1,128}$/
export const callerMetadata = z.strictObject({
  eventType: z.string().regex(EVENT_TYPE),
  id: z.string().regex(OPAQUE_ID),
})
/** Event type plus an opaque id. No message content. */
export type SlackMessageMetadata = Readonly<z.infer<typeof callerMetadata>>

/** Stable failure codes of `@kit/slack` (ADR-0021). */
export type SlackErrorCode =
  | 'rate_limited'
  | 'provider_unavailable'
  | 'network_error'
  | 'invalid_response'
  | 'auth_revoked'
  | 'auth_indeterminate'
  | 'token_expired'
  | 'installation_unavailable'
  | 'installer_authority_lost'
  | 'destination_invalid'
  | 'identity_unavailable'
  | 'payload_invalid'
  | 'missing_scope'
  | 'configuration_invalid'
  | 'secret_unavailable'
  | 'flow_invalid'
  | 'workspace_conflict'
  | 'workspace_unsupported'
  | 'identity_invalid'
  | 'provider_error'

/** `providerCode` is filtered to `[a-z0-9_]{1,64}` or `unknown_error`; never provider text. */
export type SlackFailure =
  | Readonly<{
      status: 'retryable'
      code: SlackErrorCode
      providerCode?: string
      retryAfterSeconds?: number
    }>
  | Readonly<{ status: 'permanent'; code: SlackErrorCode; providerCode?: string }>
export type SlackOutcome<T> = Readonly<{ status: 'ok'; value: T }> | SlackFailure
export type SlackInstallationRef = Readonly<{
  orgId: string
  installationId: string
  generation: number
}>
export type BeginAuthorizationInput = Readonly<{
  actor: SlackSessionActor
  purpose: SlackAuthorizationPurpose
}>
export type CompleteAuthorizationInput = Readonly<{
  actor: SlackSessionActor
  purpose: SlackAuthorizationPurpose
  callback: SlackCallback
}>
export type SlackInstallationStatusReason =
  | 'auth_indeterminate'
  | 'revocation_requested'
  | 'token_revoked'
  | 'account_inactive'
  | 'token_expired'
export type SlackInstallationStatus = 'active' | 'revoked' | 'disconnecting'
export type SlackInstallationView = Readonly<{
  installationId: string
  orgId: string
  teamId: string
  teamName: string
  generation: number
  status: SlackInstallationStatus
  statusReason: SlackInstallationStatusReason | null
  grantedScopes: readonly string[]
  updatedAt: number
}>
export type SlackUserMatch =
  | Readonly<{ kind: 'linked'; slackUserId: string; source: 'oidc' | 'email' }>
  | Readonly<{
      kind: 'unmapped'
      reason: 'email_unverified' | 'email_absent' | 'user_not_found' | 'slack_user_inactive'
    }>
export type SlackChannelView = Readonly<{
  id: string
  name: string
  isPrivate: boolean
  isShared: boolean
}>
/**
 * Per-call opt-in: a private channel may also hold active bots of the installation's workspace.
 * Absent, only full workspace members and this installation's bot are admitted.
 */
export type SlackChannelAudiencePolicy = 'private_workspace_bots'
/** An audience verdict without member identity or provider payload. */
export type SlackChannelAudienceOutcome =
  | Readonly<{ status: 'ok'; value: Readonly<{ kind: 'internal_only' }> }>
  | Readonly<{
      status: 'permanent'
      code: 'guest_member' | 'external_member' | 'audience_too_large' | 'audience_unreadable'
    }>
  | Readonly<{
      status: 'retryable'
      code: 'audience_unreadable'
      retryAfterSeconds?: number
    }>
export type SlackPlainText = Readonly<{
  type: 'plain_text'
  text: string
  emoji?: boolean
}>
export type SlackText =
  | SlackPlainText
  | Readonly<{
      type: 'mrkdwn'
      text: string
      verbatim?: boolean
    }>
export type SlackSection = Readonly<{ type: 'section'; block_id?: string }> &
  (
    | Readonly<{ text: SlackText; fields?: readonly SlackText[] }>
    | Readonly<{ text?: SlackText; fields: readonly SlackText[] }>
  )
export type SlackBlock =
  | SlackSection
  | Readonly<{ type: 'header'; text: SlackPlainText; block_id?: string }>
  | Readonly<{ type: 'context'; elements: readonly SlackText[]; block_id?: string }>
  | Readonly<{ type: 'divider'; block_id?: string }>
export type SlackMessage = Readonly<{
  text: string
  blocks?: readonly SlackBlock[]
}>
export type SlackLabeledLink = Readonly<{ href: string; label: string }>
export type SlackAddress =
  | Readonly<{ kind: 'channel'; slackChannelId: string }>
  | Readonly<{ kind: 'user'; user: SlackUser }>
export type PostMessageInput = SlackInstallationRef &
  Readonly<{
    address: SlackAddress
    message: SlackMessage
    metadata?: SlackMessageMetadata
  }>
export type SlackReceipt = Readonly<{ channelId: string; ts: string }>
export type SlackHistoryMessage = Readonly<{
  ts: string
  threadTs: string | null
  subtype: string | null
  userId: string | null
  text: string
  replyCount: number
  fileIds: readonly string[]
  metadata: SlackMessageMetadata | null
}>
export type SlackAppUser = SlackUser & Readonly<{ name: string | null }>
export type SlackMentionInput = SlackInstallationRef &
  Readonly<{
    channelId: string
    userId: string
    readAppUser: (
      input: Readonly<{ orgId: string; userId: string }>,
    ) => Promise<SlackAppUser | null>
    text: string
    link: SlackLabeledLink
    allowedAppOrigins: readonly string[]
  }>
export type SlackAuditAction =
  | 'slack.connected'
  | 'slack.installation_refused'
  | 'slack.disconnect_requested'
  | 'slack.disconnected'
  | 'slack.revoked'
  | 'slack.auth_disabled'
  | 'slack.user_linked'
  | 'slack.user_unlinked'
  | 'slack.user_mentioned'
  | 'slack.mention_unavailable'
export type SlackAuditEvent = Readonly<{
  action: SlackAuditAction
  orgId: string
  installationId: string | null
  actorUserId: string | null
  subjectUserId?: string
  meta: Readonly<{
    generation?: number
    reason?: SlackErrorCode
    statusReason?: SlackInstallationStatusReason
  }>
}>
/** Dedicated AES-256-GCM keys, non-extractable, `encrypt`+`decrypt`; distinct identifiers. */
export type SlackKeyring = Readonly<{
  current: Readonly<{ id: string; key: CryptoKey }>
  previous?: Readonly<{ id: string; key: CryptoKey }>
}>
export type SlackOptions = Readonly<{
  database: KitD1Database
  deploymentId: string
  oauth: Readonly<{
    clientId: string
    clientSecret: string
    expectedAppId: string
    installationRedirectUri: string
    userLinkRedirectUri: string
  }>
  keyring: SlackKeyring
  fetch: typeof fetch
  crypto: Crypto
  now: () => number
  audit: (event: SlackAuditEvent) => Promise<void>
  /** When true, installation requests history scopes and channel history can be read. */
  history?: boolean
}>
export type Slack = Readonly<{
  beginAuthorization(input: BeginAuthorizationInput): Promise<
    SlackOutcome<
      Readonly<{
        authorizationUrl: string
        expiresAt: number
      }>
    >
  >
  completeAuthorization(input: CompleteAuthorizationInput): Promise<
    SlackOutcome<
      Readonly<{
        installation: SlackInstallationView
        linkedSlackUserId?: string
      }>
    >
  >
  installation(orgId: string): Promise<SlackInstallationView | null>
  disconnect(
    input: SlackInstallationRef & Readonly<{ actorUserId: string }>,
  ): Promise<SlackOutcome<Readonly<{ disconnected: true }>>>
  resolveUser(
    input: SlackInstallationRef & Readonly<{ user: SlackUser }>,
  ): Promise<SlackOutcome<SlackUserMatch>>
  unlinkUser(
    input: SlackInstallationRef & Readonly<{ userId: string }>,
  ): Promise<SlackOutcome<Readonly<{ unlinked: true }>>>
  listChannels(
    input: SlackInstallationRef & Readonly<{ cursor?: string; limit?: number }>,
  ): Promise<
    SlackOutcome<
      Readonly<{
        items: readonly SlackChannelView[]
        nextCursor: string | null
      }>
    >
  >
  checkChannel(
    input: SlackInstallationRef & Readonly<{ slackChannelId: string }>,
  ): Promise<SlackOutcome<SlackChannelView>>
  checkChannelAudience(
    input: SlackInstallationRef & Readonly<{ slackChannelId: string }>,
    options?: Readonly<{ audiencePolicy?: SlackChannelAudiencePolicy }>,
  ): Promise<SlackChannelAudienceOutcome>
  readChannelHistory(
    input: SlackInstallationRef &
      Readonly<{
        slackChannelId: string
        oldest: string
        latest: string
        cursor?: string
        limit?: number
      }>,
  ): Promise<
    SlackOutcome<Readonly<{ messages: readonly SlackHistoryMessage[]; nextCursor: string | null }>>
  >
  postMessage(input: PostMessageInput): Promise<SlackOutcome<SlackReceipt>>
  mentionOnChannel(input: SlackMentionInput): Promise<SlackOutcome<SlackReceipt>>
}>
