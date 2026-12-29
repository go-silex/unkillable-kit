import * as z from 'zod'
import type { SlackSessionActor } from './types'

export const purposeSchema = z.enum(['installation', 'user_link'])
export type SlackAuthorizationPurpose = z.infer<typeof purposeSchema>

/** Exactly `code` or `error` beside `state`. */
export const callbackSchema = z.union([
  z.strictObject({ state: z.string().max(64), code: z.string().regex(/^[!-~]{1,512}$/) }),
  z.strictObject({ state: z.string().max(64), error: z.string().min(1).max(128) }),
])
export type SlackCallback = Readonly<z.infer<typeof callbackSchema>>

export type BeginAuthorizationInput = Readonly<{
  actor: SlackSessionActor
  purpose: SlackAuthorizationPurpose
}>
export type CompleteAuthorizationInput = Readonly<{
  actor: SlackSessionActor
  purpose: SlackAuthorizationPurpose
  callback: SlackCallback
}>
