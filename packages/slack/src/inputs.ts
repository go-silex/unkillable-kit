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
