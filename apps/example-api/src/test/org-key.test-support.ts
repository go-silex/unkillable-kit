import { expect } from 'vitest'
import { type ApiApp, type ApiEnv, sessionHeaders } from './api-fixture'

/** Mint an org-bound `read`/`write`/`admin` API key with a signed-in session. */
export async function mintOrgKey(
  app: ApiApp,
  env: ApiEnv,
  cookie: string,
  organizationId: string,
  name?: string,
) {
  const mint = await app.request(
    '/api/keys',
    {
      method: 'POST',
      headers: sessionHeaders(cookie),
      body: JSON.stringify({ organizationId, name, scopes: ['read', 'write', 'admin'] }),
    },
    env,
  )
  expect(mint.status).toBe(200)
  const body = (await mint.json()) as { key: string; keyPrefix: string }
  expect(body.key.startsWith('sk_')).toBe(true)
  return body
}
