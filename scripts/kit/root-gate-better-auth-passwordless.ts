import assert from 'node:assert/strict'

export async function provePasswordRoutesAbsent(
  fetch: (url: string, init: RequestInit) => Promise<Response>,
  origin: string,
  clientOrigin: string,
  email: string,
  password: string,
  state: () => Promise<string>,
  token: string,
) {
  const before = await state()
  const resetCallback = new URL(`/api/auth/reset-password/${token}`, origin)
  resetCallback.searchParams.set('callbackURL', `${clientOrigin}/reset`)
  for (const [method, path, body] of [
    ['POST', '/api/auth/sign-in/email', { email, password }],
    ['POST', '/api/auth/sign-up/email', { name: 'Root Fixture', email, password }],
    ['POST', '/api/auth/request-password-reset', { email, redirectTo: `${clientOrigin}/reset` }],
    ['GET', resetCallback.pathname + resetCallback.search, undefined],
    ['POST', '/api/auth/reset-password', { token, newPassword: password }],
    ['POST', '/api/auth/change-password', { currentPassword: password, newPassword: password }],
  ] as const) {
    const response = await fetch(`${origin}${path}`, {
      method,
      headers: { origin: clientOrigin, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    assert.equal(
      response.status,
      404,
      `${method} ${path}: password authentication disabled; expected HTTP 404`,
    )
    assert.equal(response.headers.getSetCookie().length, 0, `${method} ${path}: issued Set-Cookie`)
    await response.arrayBuffer()
    assert.equal(await state(), before, `${method} ${path}: changed Better Auth state`)
  }
}

// Included only in the disposable esbuild instrumentation of the enrolled factory.
export function passwordlessProof(
  challenge: string,
  email: string,
  proofHeader: string,
  replayHeader: string,
) {
  return `
      if (request.method === 'GET' && new URL(request.url).pathname === '/api/auth/get-session' &&
          request.headers.get(${JSON.stringify(proofHeader)}) === ${JSON.stringify(challenge)}) {
        const replay = request.headers.get(${JSON.stringify(replayHeader)})
        if (replay !== null) {
          const digest = await attest(replay, replay)
          return digest ? new Response(null, { headers: { [${JSON.stringify(proofHeader)}]: digest } }) : new Response(null, { status: 401 })
        }
        let link
        const issuer = factory({ ...options,
          emailPort: { send: async () => ({ ok: true, transport: 'log' }) },
          emailConfig: { productName: 'Root fixture', fallbackLocale: 'en', resolveRecipientLocale: () => undefined,
            render: ({ url }) => { link = url; return { subject: '', text: '', html: '' } } },
        })
        const headers = { origin: ${JSON.stringify('https://root-client.example.invalid')}, 'content-type': 'application/json' }
        const start = await issuer.handler(new Request(new URL('/api/auth/sign-in/magic-link', request.url), {
          method: 'POST', headers, body: JSON.stringify({ email: ${JSON.stringify(email)} }),
        }))
        if (!start.ok || !link) return new Response(null, { status: 502 })
        const verification = new URL(link)
        verification.searchParams.delete('callbackURL')
        const issued = await issuer.handler(new Request(verification, { headers }))
        if (!issued.ok) return new Response(null, { status: 502 })
        const cookies = issued.headers.getSetCookie()
        const digest = await attest(cookies, cookies.map((cookie) => cookie.split(';', 1)[0]).join('; '))
        if (!digest) return new Response(null, { status: 502 })
        const response = new Response(null, { headers: { [${JSON.stringify(proofHeader)}]: digest,
          'x-root-fixture-issuer-cookies': encodeURIComponent(JSON.stringify(cookies)) } })
        for (const cookie of cookies) response.headers.append('Set-Cookie', cookie)
        return response
      }
`
}
