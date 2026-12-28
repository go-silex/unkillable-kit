import { generateKeyPairSync, sign } from 'node:crypto'
import { vi } from 'vitest'

export const GOOGLE_CLIENT = 'google-client-id'
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const googleJwk = {
  ...publicKey.export({ format: 'jwk' }),
  kid: 'google-test-key',
  alg: 'RS256',
  use: 'sig',
}

/** A Google ID token signed by {@link googleJwk}; `claims` replace the default identity. */
function googleIdToken(emailVerified: boolean, claims: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000)
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const payload = `${encode({ alg: 'RS256', kid: googleJwk.kid, typ: 'JWT' })}.${encode({
    iss: 'https://accounts.google.com',
    aud: GOOGLE_CLIENT,
    iat: now,
    exp: now + 3600,
    sub: 'google-subject',
    name: 'Google User',
    email: 'google@example.test',
    email_verified: emailVerified,
    hd: 'example.test',
    ...claims,
  })}`
  return `${payload}.${sign('RSA-SHA256', Buffer.from(payload), privateKey).toString('base64url')}`
}

/** Stubs Google's token and key endpoints, refusing any other request; the caller unstubs. */
export function googleBoundary(
  emailVerified: boolean,
  claims?: Record<string, unknown>,
  accessToken = 'unused',
) {
  const token = googleIdToken(emailVerified, claims)
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : String(input)
      if (url === 'https://oauth2.googleapis.com/token')
        return Response.json({
          access_token: accessToken,
          token_type: 'Bearer',
          expires_in: 3600,
          id_token: token,
        })
      if (url === 'https://www.googleapis.com/oauth2/v3/certs')
        return Response.json({ keys: [googleJwk] })
      throw new Error(`Unexpected external request: ${url}`)
    }),
  )
}
