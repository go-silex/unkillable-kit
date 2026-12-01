const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false })
const BASE64URL = /^[A-Za-z0-9_-]*$/

export function utf8(text: string): Uint8Array<ArrayBuffer> {
  const encoded = encoder.encode(text)
  const bytes = new Uint8Array(encoded.byteLength)
  bytes.set(encoded)
  return bytes
}

/** Strict UTF-8 decoding; throws on malformed bytes. */
export function fromUtf8(bytes: ArrayBuffer | Uint8Array<ArrayBuffer>): string {
  return decoder.decode(bytes)
}

export function base64url(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/[=]+$/, '')
}

/** Canonical unpadded base64url only; anything else is `null`. */
export function fromBase64url(text: string): Uint8Array<ArrayBuffer> | null {
  if (!BASE64URL.test(text) || text.length % 4 === 1) return null
  const padded = text.replaceAll('-', '+').replaceAll('_', '/')
  const binary = atob(padded + '='.repeat((4 - (padded.length % 4)) % 4))
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return base64url(bytes) === text ? bytes : null
}

export async function sha256(crypto: Crypto, data: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', data))
}

export async function sha256Hex(crypto: Crypto, text: string): Promise<string> {
  let hex = ''
  for (const byte of await sha256(crypto, utf8(text))) hex += byte.toString(16).padStart(2, '0')
  return hex
}

/** CSPRNG bytes as unpadded base64url (32 bytes → 43 characters). */
export function randomToken(crypto: Crypto, length = 32): string {
  return base64url(crypto.getRandomValues(new Uint8Array(length)))
}
