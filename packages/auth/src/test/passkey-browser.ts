/** One browser on pages at `origin`, calling a passkey mount at `api`: cookies and ceremonies. */
import * as z from 'zod'
import type { Authenticator } from './passkey-authenticator'

const ceremony = z.object({ challenge: z.string() })
const signedIn = z.object({ user: z.object({ id: z.string() }) }).nullable()

/** What the authenticator and browser report instead of the honest answer. */
type Tampering = { origin?: string; userVerified?: boolean }

type Reply = { status: number; headers: Headers; body: unknown }

export function passkeyBrowser(
  origin: string,
  send: (url: string, init: { method: string; headers: Headers; body?: string }) => Promise<Reply>,
  api = origin,
) {
  const jar = new Map<string, string>()

  async function call(
    method: 'GET' | 'POST',
    path: string,
    body?: object,
    page: HeadersInit = { origin },
  ) {
    const headers = new Headers(page)
    if (jar.size) headers.set('cookie', [...jar].map((pair) => pair.join('=')).join('; '))
    if (body) headers.set('content-type', 'application/json')
    const reply = await send(`${api}/api/auth${path}`, {
      method,
      headers,
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
    for (const cookie of reply.headers.getSetCookie()) {
      const [pair = ''] = cookie.split(';', 1)
      const at = pair.indexOf('=')
      if (/max-age=0/i.test(cookie)) jar.delete(pair.slice(0, at))
      else jar.set(pair.slice(0, at), pair.slice(at + 1))
    }
    return reply
  }

  return {
    call,
    async signUp(email: string, password: string) {
      const reply = await call('POST', '/sign-up/email', { name: 'Synthetic', email, password })
      return signedIn.unwrap().parse(reply.body).user.id
    },
    async userId() {
      return signedIn.parse((await call('GET', '/get-session')).body)?.user.id ?? null
    },
    registerOptions: () => call('GET', '/passkey/generate-register-options'),
    async enroll(authenticator: Authenticator, tampering: Tampering = {}, body: object = {}) {
      const options = await call('GET', '/passkey/generate-register-options')
      if (options.status !== 200) return options
      const { challenge } = ceremony.parse(options.body)
      const response = authenticator.register({ challenge, origin, ...tampering })
      return call('POST', '/passkey/verify-registration', { response, ...body })
    },
    async signIn(authenticator: Authenticator, tampering: Tampering = {}, body: object = {}) {
      const options = await call('GET', '/passkey/generate-authenticate-options')
      const { challenge } = ceremony.parse(options.body)
      const response = authenticator.assert({ challenge, origin, ...tampering })
      return call('POST', '/passkey/verify-authentication', { response, ...body })
    },
  }
}
