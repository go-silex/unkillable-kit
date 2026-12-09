import { base64url, fromBase64url, fromUtf8, utf8 } from './encoding'
import { permanent } from './failures'
import type { SlackContext } from './store'
import type { SlackInstallationRef, SlackOutcome } from './types'

/** Slack's own cursor: printable ASCII, sealed with this installation's generation. */
export const SLACK_CURSOR = /^[!-~]{1,512}$/
/** AES-GCM output for a 512-character cursor stays well under this App cursor cap. */
const CURSOR_MAX = 2048
const IV_BYTES = 12
const TAG_BYTES = 16

export type CursorPurpose = 'channels' | 'history'

function cursorAad(
  ctx: SlackContext,
  ref: SlackInstallationRef,
  purpose: CursorPurpose,
): Uint8Array<ArrayBuffer> {
  const binding = [ctx.options.deploymentId, ref.orgId, ref.installationId, ref.generation]
  // Channel listing keeps its historical binding. History adds a purpose so the cursors cannot be swapped.
  const parts = purpose === 'channels' ? binding : [...binding, purpose]
  return utf8(JSON.stringify(parts))
}

function copyBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy
}

export async function sealCursor(
  ctx: SlackContext,
  ref: SlackInstallationRef,
  providerCursor: string,
  purpose: CursorPurpose,
): Promise<string> {
  const iv = ctx.options.crypto.getRandomValues(new Uint8Array(IV_BYTES))
  const sealed = new Uint8Array(
    await ctx.options.crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: cursorAad(ctx, ref, purpose), tagLength: 128 },
      ctx.options.keyring.current.key,
      utf8(providerCursor),
    ),
  )
  const bytes = new Uint8Array(iv.byteLength + sealed.byteLength)
  bytes.set(iv)
  bytes.set(sealed, iv.byteLength)
  return base64url(bytes)
}

/** Current key, then the previous one. A binding or integrity miss is not a syntax error. */
export async function openCursor(
  ctx: SlackContext,
  ref: SlackInstallationRef,
  cursor: string,
  purpose: CursorPurpose,
): Promise<string | null | 'malformed'> {
  if (cursor.length > CURSOR_MAX) return 'malformed'
  const bytes = fromBase64url(cursor)
  if (!bytes || bytes.byteLength <= IV_BYTES + TAG_BYTES) return 'malformed'
  const iv = copyBytes(bytes.subarray(0, IV_BYTES))
  const sealed = copyBytes(bytes.subarray(IV_BYTES))
  const keys = [ctx.options.keyring.current.key, ctx.options.keyring.previous?.key].filter(
    (key): key is CryptoKey => key !== undefined,
  )
  for (const key of keys) {
    try {
      const plain = fromUtf8(
        await ctx.options.crypto.subtle.decrypt(
          { name: 'AES-GCM', iv, additionalData: cursorAad(ctx, ref, purpose), tagLength: 128 },
          key,
          sealed,
        ),
      )
      return SLACK_CURSOR.test(plain) ? plain : 'malformed'
    } catch {
      // The other key may still own this cursor.
    }
  }
  return null
}

/** Refuses a stale, foreign or forged cursor before any provider call. */
export async function slackCursor(
  ctx: SlackContext,
  ref: SlackInstallationRef,
  cursor: string | undefined,
  purpose: CursorPurpose,
): Promise<SlackOutcome<string | undefined>> {
  if (cursor === undefined) return { status: 'ok', value: undefined }
  const opened = await openCursor(ctx, ref, cursor, purpose)
  if (opened === 'malformed') return permanent('payload_invalid')
  if (!opened) return permanent('installation_unavailable')
  return { status: 'ok', value: opened }
}
