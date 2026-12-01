import * as z from 'zod'
import { base64url, fromBase64url, fromUtf8, utf8 } from './encoding'
import type { SlackKeyring } from './types'

/** Expected coordinates, rebuilt from the caller's reference and the row, never from the blob. */
export type TokenCoordinates = Readonly<{
  orgId: string
  installationId: string
  teamId: string
  generation: number
}>

export type Vault = Readonly<{
  /** Encrypts with the current key and a fresh 12-byte IV. */
  seal(token: string, at: TokenCoordinates): Promise<string>
  /** `null` for any invalid version, algorithm, key id, IV, tag or AAD. */
  open(envelope: string, at: TokenCoordinates): Promise<string | null>
}>

const IV_BYTES = 12
const TAG_BITS = 128

const envelopeSchema = z.strictObject({
  v: z.literal(1),
  alg: z.literal('A256GCM'),
  kid: z.string().min(1).max(64),
  iv: z.string().length(16),
  ciphertext: z.string().min(23).max(4000),
})

function parseEnvelope(text: string) {
  try {
    const parsed = envelopeSchema.safeParse(JSON.parse(text))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

export function createVault(keyring: SlackKeyring, crypto: Crypto, deploymentId: string): Vault {
  const aad = (at: TokenCoordinates, kid: string) =>
    utf8(
      JSON.stringify([
        '@kit/slack',
        1,
        'bot-token',
        deploymentId,
        at.orgId,
        at.installationId,
        at.teamId,
        at.generation,
        kid,
      ]),
    )
  // `kid` selects one exact key; keys are never tried in turn.
  const keyFor = (kid: string) => {
    if (kid === keyring.current.id) return keyring.current.key
    return keyring.previous?.id === kid ? keyring.previous.key : null
  }

  return {
    async seal(token, at) {
      const { id, key } = keyring.current
      const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES))
      const sealed = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: aad(at, id), tagLength: TAG_BITS },
        key,
        utf8(token),
      )
      return JSON.stringify({
        v: 1,
        alg: 'A256GCM',
        kid: id,
        iv: base64url(iv),
        ciphertext: base64url(new Uint8Array(sealed)),
      })
    },
    async open(text, at) {
      const envelope = parseEnvelope(text)
      if (!envelope) return null
      const key = keyFor(envelope.kid)
      const iv = fromBase64url(envelope.iv)
      const sealed = fromBase64url(envelope.ciphertext)
      if (!(key && iv?.length === IV_BYTES && sealed && sealed.length > TAG_BITS / 8)) return null
      try {
        const plain = await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv, additionalData: aad(at, envelope.kid), tagLength: TAG_BITS },
          key,
          sealed,
        )
        return fromUtf8(plain)
      } catch {
        return null
      }
    },
  }
}
