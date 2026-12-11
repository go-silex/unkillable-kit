import { generateKeyPairSync, sign } from 'node:crypto'
import { readKitSchemaSql } from '@kit/db/kit-schema'
import { createSqliteD1 } from '@kit/db/testing'
import { isAPIError } from 'better-auth/api'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { createBetterAuth, type KitBetterAuth } from '../better-auth-factory'
import type { GoogleSignInOptions } from './sign-in'

const origin = 'https://auth.example.test'
const appOrigin = 'https://app.example.test'
const googleErrorURL = `${appOrigin}/auth/sign-in`
const clientId = 'google-client-id'
const google = { clientId, clientSecret: 'google-client-secret', allowedDomains: ['example.test'] }
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const jwk = {
  ...publicKey.export({ format: 'jwk' }),
  kid: 'test-google-key',
  alg: 'RS256',
  use: 'sig',
}

type Profile = {
  email: string
  email_verified: boolean
  hd?: string
  sub?: string
}

function idToken(profile: Profile) {
  const now = Math.floor(Date.now() / 1000)
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const payload = `${encode({ alg: 'RS256', kid: jwk.kid, typ: 'JWT' })}.${encode({
    iss: 'https://accounts.google.com',
    aud: clientId,
    iat: now,
    exp: now + 3600,
    sub: 'google-subject',
    name: 'Existing User',
    ...profile,
  })}`
  return `${payload}.${sign('RSA-SHA256', Buffer.from(payload), privateKey).toString('base64url')}`
}

function setup(
  options: {
    configured?: boolean
    publicSignup?: boolean
    disablePasswordAuth?: boolean
    disabled?: boolean
    existing?: boolean
    allowedDomains?: string[]
    email?: string
    verified?: boolean
    credential?: boolean
    googleOptions?: GoogleSignInOptions
    googleErrorURL?: string
  } = {},
) {
  const sqlite = new Database(':memory:')
  onTestFinished(() => {
    sqlite.close()
  })
  sqlite.exec(`
    CREATE TABLE user (id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE,
      email_verified INTEGER NOT NULL DEFAULT 0, image TEXT, disabled INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE session (id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, token TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, ip_address TEXT, user_agent TEXT,
      user_id TEXT NOT NULL, active_organization_id TEXT);
    CREATE TABLE account (id TEXT PRIMARY KEY, account_id TEXT NOT NULL, provider_id TEXT NOT NULL,
      issuer TEXT NOT NULL DEFAULT 'local:credential', user_id TEXT NOT NULL, access_token TEXT,
      refresh_token TEXT, id_token TEXT, access_token_expires_at INTEGER, refresh_token_expires_at INTEGER,
      scope TEXT, password TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      UNIQUE (issuer, account_id));
    CREATE TABLE verification (id TEXT PRIMARY KEY, identifier TEXT NOT NULL, value TEXT NOT NULL,
      expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
  `)
  sqlite.exec(readKitSchemaSql('0029_credential_generation.sql'))
  sqlite.exec(readKitSchemaSql('0032_session_credential_generation.sql'))
  if (options.existing !== false) {
    sqlite
      .prepare(
        'INSERT INTO user (id, name, email, email_verified, disabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        'existing-user',
        'Existing User',
        options.email ?? 'person@example.test',
        options.verified === false ? 0 : 1,
        options.disabled ? 1 : 0,
        Date.now(),
        Date.now(),
      )
  }
  if (options.credential) {
    sqlite
      .prepare(
        `INSERT INTO account (id, account_id, provider_id, user_id, password, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'credential-id',
        'existing-user',
        'credential',
        'existing-user',
        'hash',
        Date.now(),
        Date.now(),
      )
  }
  const makeAuth = () =>
    createBetterAuth({
      database: createSqliteD1(sqlite),
      secret: 'test-better-auth-secret-xxxxxxxx32c!!',
      baseURL: origin,
      trustedOrigins: [origin, appOrigin],
      ...(options.googleErrorURL === undefined ? {} : { googleErrorURL: options.googleErrorURL }),
      useSecureCookies: false,
      allowPublicSignup: options.publicSignup ?? false,
      disablePasswordAuth: options.disablePasswordAuth,
      ...(options.configured === false
        ? {}
        : {
            google: options.googleOptions ?? {
              ...google,
              allowedDomains: options.allowedDomains ?? google.allowedDomains,
            },
          }),
    })
  return { auth: makeAuth(), makeAuth, sqlite }
}

function googleBoundary(
  profile: Profile,
  invalidSignature = false,
  profilesByCode: Record<string, Profile> = {},
) {
  const calls: string[] = []
  const token = idToken(profile)
  const sentToken = invalidSignature
    ? `${token.slice(0, token.lastIndexOf('.') + 1)}invalid`
    : token
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input)
      calls.push(url)
      if (url === 'https://oauth2.googleapis.com/token') {
        const code = new URLSearchParams(String(init?.body)).get('code')
        const selectedProfile = code ? profilesByCode[code] : undefined
        return Response.json({
          access_token: 'google-access-token',
          refresh_token: 'google-refresh-token',
          token_type: 'Bearer',
          expires_in: 3600,
          id_token: selectedProfile ? idToken(selectedProfile) : sentToken,
        })
      }
      if (url === 'https://www.googleapis.com/oauth2/v3/certs')
        return Response.json({ keys: [jwk] })
      throw new Error(`Unexpected external request: ${url}`)
    }),
  )
  return { calls, token: sentToken }
}

async function post(auth: KitBetterAuth, path: string, body: object, cookie?: string) {
  try {
    return await auth.handler(
      new Request(`${origin}/api/auth${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin, ...(cookie ? { cookie } : {}) },
        body: JSON.stringify(body),
      }),
    )
  } catch (error) {
    if (!isAPIError(error)) throw error
    return Response.json(error.body, { status: error.statusCode })
  }
}

function responseCookies(response: Response) {
  return response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(';', 1)[0])
    .join('; ')
}

async function callbackRequest(auth: KitBetterAuth, code = 'google-authorization-code') {
  const start = await auth.handler(
    new Request(`${origin}/api/auth/sign-in/social`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ provider: 'google', callbackURL: `${origin}/done` }),
    }),
  )
  expect(start.status).toBe(200)
  const { url } = (await start.json()) as { url: string }
  const authorization = new URL(url)
  expect(authorization.origin).toBe('https://accounts.google.com')
  const state = authorization.searchParams.get('state')
  expect(state).toBeTruthy()
  const cookies = start.headers
    .getSetCookie()
    .map((cookie) => cookie.split(';', 1)[0])
    .join('; ')
  return new Request(
    `${origin}/api/auth/callback/google?${new URLSearchParams({ code, state: state! })}`,
    { headers: { cookie: cookies } },
  )
}

async function callback(auth: KitBetterAuth) {
  const request = await callbackRequest(auth)
  let result: Response
  try {
    result = await auth.handler(request)
  } catch (error) {
    if (!isAPIError(error)) throw error
    result = new Response(null, { status: error.statusCode })
  }
  return result
}

function rows(sqlite: Database.Database, table: 'user' | 'account' | 'session' | 'verification') {
  return sqlite.prepare(`SELECT * FROM "${table}"`).all() as Record<string, unknown>[]
}

function snapshot(sqlite: Database.Database) {
  return {
    user: rows(sqlite, 'user'),
    account: rows(sqlite, 'account'),
    session: rows(sqlite, 'session'),
    verification: rows(sqlite, 'verification'),
  }
}

function captureLogs() {
  const spies = ['log', 'warn', 'error', 'debug'].map((level) =>
    vi.spyOn(console, level as 'log' | 'warn' | 'error' | 'debug').mockImplementation(() => {}),
  )
  onTestFinished(() => {
    for (const spy of spies) spy.mockRestore()
  })
  return (token: string) => {
    for (const spy of spies) {
      const output = JSON.stringify(spy.mock.calls)
      for (const secret of [
        google.clientSecret,
        'google-access-token',
        'google-refresh-token',
        token,
      ])
        expect(output).not.toContain(secret)
    }
  }
}

afterEach(() => vi.unstubAllGlobals())

describe('Google sign-in with password authentication disabled', () => {
  it('completes the callback and reads the issued session', async () => {
    const { auth } = setup({ disablePasswordAuth: true, credential: true })
    googleBoundary({ email: 'person@example.test', email_verified: true, hd: 'example.test' })
    const response = await callback(auth)
    expect(response.headers.get('location')).toBe(`${origin}/done`)
    const session = await auth.api.getSession({
      headers: new Headers({ cookie: responseCookies(response) }),
    })
    expect(session?.user.id).toBe('existing-user')
  })
})

describe('Google sign-in through Better Auth', () => {
  const authoritative = {
    clientId,
    clientSecret: google.clientSecret,
    anyAuthoritativeAccount: true,
  } as const

  it.each([
    ['Gmail without hd', { email: 'person@gmail.com', email_verified: true }, true],
    [
      'Workspace without configured domain',
      { email: 'person@other.test', email_verified: true, hd: 'other.test' },
      true,
    ],
    ['third-party address without hd', { email: 'person@other.test', email_verified: true }, false],
    ['unverified Google email', { email: 'person@gmail.com', email_verified: false }, false],
    ['empty hosted domain', { email: 'person@other.test', email_verified: true, hd: ' ' }, false],
  ])('authoritative mode handles %s', async (_label, profile, accepted) => {
    const { auth, sqlite } = setup({ email: profile.email, googleOptions: authoritative })
    const before = snapshot(sqlite)
    googleBoundary(profile)
    const response = await callback(auth)
    expect(response.headers.get('location')).toBe(
      accepted ? `${origin}/done` : `${origin}/login?error=unable_to_get_user_info`,
    )
    if (accepted) {
      expect(rows(sqlite, 'session')).toHaveLength(1)
      expect(rows(sqlite, 'account')).toMatchObject([
        { provider_id: 'google', user_id: 'existing-user' },
      ])
    } else {
      expect(snapshot(sqlite)).toEqual(before)
    }
  })

  it.each([
    ['both modes', { ...google, anyAuthoritativeAccount: true }],
    ['neither mode', { clientId, clientSecret: google.clientSecret }],
    ['false mode', { clientId, clientSecret: google.clientSecret, anyAuthoritativeAccount: false }],
    ['false mode with domains', { ...google, anyAuthoritativeAccount: false }],
    ['empty domains', { ...google, allowedDomains: [] }],
  ])('rejects invalid Google configuration: %s', (_label, options) => {
    expect(() => setup({ googleOptions: options as GoogleSignInOptions })).toThrow(
      'Invalid Google sign-in configuration',
    )
  })
  it('pins the configured mode even if the caller mutates its options', async () => {
    const options = { ...google }
    const { auth, sqlite } = setup({ email: 'person@gmail.com', googleOptions: options })
    const before = snapshot(sqlite)
    Reflect.set(options, 'anyAuthoritativeAccount', true)
    Reflect.deleteProperty(options, 'allowedDomains')
    googleBoundary({ email: 'person@gmail.com', email_verified: true })
    expect((await callback(auth)).headers.get('location')).toBe(
      `${origin}/login?error=unable_to_get_user_info`,
    )
    expect(snapshot(sqlite)).toEqual(before)
  })

  it.each([
    ['allowlisted domains', google],
    ['authoritative accounts', authoritative],
  ])('verifies and links an invited unverified user in %s mode', async (_label, googleOptions) => {
    const admit = vi.fn(() => true)
    const { auth, sqlite } = setup({ verified: false, googleOptions: { ...googleOptions, admit } })
    googleBoundary({ email: 'person@example.test', email_verified: true, hd: 'example.test' })
    expect((await callback(auth)).headers.get('location')).toBe(`${origin}/done`)
    expect(rows(sqlite, 'user')).toMatchObject([{ email_verified: 1 }])
    expect(rows(sqlite, 'account')).toMatchObject([
      { provider_id: 'google', user_id: 'existing-user' },
    ])
    expect(rows(sqlite, 'session')).toHaveLength(1)
    expect(admit).not.toHaveBeenCalled()
  })

  it.each([
    ['allowlist with credential', google, false, true],
    ['authoritative with credential', authoritative, false, true],
    ['allowlist with public signup', google, true, false],
    ['authoritative with public signup', authoritative, true, false],
  ])(
    'refuses unverified first link: %s',
    async (_label, googleOptions, publicSignup, credential) => {
      const admit = vi.fn(() => true)
      const { auth, sqlite } = setup({
        verified: false,
        googleOptions: { ...googleOptions, admit },
        publicSignup,
        credential,
      })
      const before = snapshot(sqlite)
      googleBoundary({ email: 'person@example.test', email_verified: true, hd: 'example.test' })
      const location = (await callback(auth)).headers.get('location')
      expect(new URL(location!).searchParams.get('error')).toBe('account_not_linked')
      expect(snapshot(sqlite)).toEqual(before)
      expect(admit).not.toHaveBeenCalled()
    },
  )
  it.each([
    ['allowlist', google],
    ['authoritative', authoritative],
  ])(
    'refuses unverified users with prior non-credential access in %s mode',
    async (_label, googleOptions) => {
      const { auth, sqlite } = setup({ verified: false, googleOptions })
      sqlite
        .prepare(
          `INSERT INTO account (id, account_id, provider_id, user_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run('other-id', 'other-subject', 'other', 'existing-user', Date.now(), Date.now())
      const before = snapshot(sqlite)
      googleBoundary({ email: 'person@example.test', email_verified: true, hd: 'example.test' })
      const location = (await callback(auth)).headers.get('location')
      expect(new URL(location!).searchParams.get('error')).toBe('account_not_linked')
      expect(snapshot(sqlite)).toEqual(before)
    },
  )

  it.each([
    ['allowlist', google],
    ['authoritative', authoritative],
  ])('refuses unverified users with a prior session in %s mode', async (_label, googleOptions) => {
    const { auth, sqlite } = setup({ verified: false, googleOptions })
    sqlite
      .prepare(
        `INSERT INTO session (id, token, user_id, expires_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run('old-session', 'old-token', 'existing-user', Date.now() + 60000, Date.now(), Date.now())
    const before = snapshot(sqlite)
    googleBoundary({ email: 'person@example.test', email_verified: true, hd: 'example.test' })
    const location = (await callback(auth)).headers.get('location')
    expect(new URL(location!).searchParams.get('error')).toBe('account_not_linked')
    expect(snapshot(sqlite)).toEqual(before)
  })

  it('allows a verified user with an existing session to link', async () => {
    const { auth, sqlite } = setup()
    sqlite
      .prepare(
        `INSERT INTO session (id, token, user_id, expires_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run('old-session', 'old-token', 'existing-user', Date.now() + 60000, Date.now(), Date.now())
    googleBoundary({ email: 'person@example.test', email_verified: true, hd: 'example.test' })
    expect((await callback(auth)).headers.get('location')).toBe(`${origin}/done`)
    expect(rows(sqlite, 'session')).toHaveLength(2)
    expect(rows(sqlite, 'account')).toMatchObject([{ provider_id: 'google' }])
  })

  it('uses the configured login URL for missing and replayed state', async () => {
    const { auth, sqlite } = setup({ googleErrorURL })
    const before = snapshot(sqlite)
    const missing = await auth.handler(
      new Request(`${origin}/api/auth/callback/google?code=google-authorization-code`),
    )
    expect(missing.status).toBe(302)
    expect(missing.headers.get('location')).toBe(`${googleErrorURL}?error=state_not_found`)
    expect(snapshot(sqlite)).toEqual(before)

    googleBoundary({ email: 'person@example.test', email_verified: true, hd: 'example.test' })
    const request = await callbackRequest(auth)
    const initial = await auth.handler(request.clone())
    expect(initial.status).toBe(302)
    expect(initial.headers.get('location')).toBe(`${origin}/done`)
    const afterSignIn = snapshot(sqlite)
    const replay = await auth.handler(request)
    expect(replay.status).toBe(302)
    expect(replay.headers.get('location')).toBe(`${googleErrorURL}?error=state_mismatch`)
    expect(snapshot(sqlite)).toEqual(afterSignIn)
  })

  it('uses the configured login URL when account lookup fails', async () => {
    const { auth, sqlite } = setup({ googleErrorURL })
    const before = snapshot(sqlite)
    const { calls } = googleBoundary({
      email: 'person@example.test',
      email_verified: true,
      hd: 'example.test',
    })
    const request = await callbackRequest(auth)
    sqlite.exec('ALTER TABLE account RENAME TO unavailable_account')
    let response: Response
    try {
      response = await auth.handler(request)
    } finally {
      sqlite.exec('ALTER TABLE unavailable_account RENAME TO account')
    }
    expect(calls).toContain('https://oauth2.googleapis.com/token')
    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe(`${googleErrorURL}?error=internal_server_error`)
    expect(snapshot(sqlite)).toEqual(before)
  })

  it.each([
    '/auth/sign-in',
    'https://untrusted.example.test/auth/sign-in',
    `blob:${appOrigin}/auth/sign-in`,
  ])('rejects invalid Google error URL %s', (url) => {
    expect(() => setup({ googleErrorURL: url })).toThrow()
  })

  it('rejects tokenless Google account linking without changing state', async () => {
    const admit = vi.fn(() => true)
    const { auth, sqlite } = setup({ googleOptions: { ...google, admit } })
    googleBoundary({ email: 'person@example.test', email_verified: true, hd: 'example.test' })
    const signedIn = await callback(auth)
    expect(signedIn.headers.get('location')).toBe(`${origin}/done`)
    const cookie = responseCookies(signedIn)
    expect(cookie).toContain('kit_session=')
    const before = snapshot(sqlite)
    const response = await post(
      auth,
      '/link-social',
      { provider: 'google', callbackURL: `${origin}/done` },
      cookie,
    )
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({
      code: 'GOOGLE_REDIRECT_ONLY',
      message: 'Google sign-in requires the redirect flow',
    })
    expect(snapshot(sqlite)).toEqual(before)
    expect(admit).not.toHaveBeenCalled()
  })

  it('links an existing user once and creates sessions on subsequent sign-ins', async () => {
    const assertSecret = captureLogs()
    const admit = vi.fn(() => true)
    const { auth, sqlite } = setup({ googleOptions: { ...google, admit } })
    const { calls, token } = googleBoundary({
      email: 'person@example.test',
      email_verified: true,
      hd: 'example.test',
    })
    for (let i = 0; i < 2; i++) {
      const response = await callback(auth)
      expect(response.headers.get('location')).toBe(`${origin}/done`)
      expect(
        response.headers.getSetCookie().some((cookie) => cookie.startsWith('kit_session=')),
      ).toBe(true)
    }
    expect(calls.filter((url) => url === 'https://oauth2.googleapis.com/token')).toHaveLength(2)
    expect(rows(sqlite, 'user')).toHaveLength(1)
    expect(rows(sqlite, 'account')).toMatchObject([
      {
        provider_id: 'google',
        issuer: 'https://accounts.google.com',
        account_id: 'google-subject',
        user_id: 'existing-user',
      },
    ])
    expect(rows(sqlite, 'session')).toHaveLength(2)
    expect(rows(sqlite, 'account')[0]).toMatchObject({
      access_token: null,
      refresh_token: null,
      id_token: null,
    })
    expect(rows(sqlite, 'session').every((session) => session.user_id === 'existing-user')).toBe(
      true,
    )
    assertSecret(token)
    expect(admit).not.toHaveBeenCalled()
  })

  it.each([
    ['missing hosted domain', { email: 'person@example.test', email_verified: true }],
    ['domain not allowed', { email: 'person@other.test', email_verified: true, hd: 'other.test' }],
    [
      'different hosted domain',
      { email: 'person@example.test', email_verified: true, hd: 'other.test' },
    ],
    [
      'hosted-domain suffix spoof',
      { email: 'person@example.test', email_verified: true, hd: 'evil-example.test' },
    ],
    [
      'unverified email',
      { email: 'person@example.test', email_verified: false, hd: 'example.test' },
    ],
  ])('rejects %s without issuing a session', async (_reason, profile) => {
    const assertSecret = captureLogs()
    const admit = vi.fn(() => true)
    const { auth, sqlite } = setup({ existing: false, googleOptions: { ...google, admit } })
    const before = snapshot(sqlite)
    const { calls, token } = googleBoundary(profile)
    const response = await callback(auth)
    expect(calls).toContain('https://oauth2.googleapis.com/token')
    expect(response.headers.get('location')).toBe(`${origin}/login?error=unable_to_get_user_info`)
    expect(snapshot(sqlite)).toEqual(before)
    expect(admit).not.toHaveBeenCalled()
    assertSecret(token)
  })

  it('rejects a Google token whose signature does not match the published key', async () => {
    const assertSecret = captureLogs()
    const admit = vi.fn(() => true)
    const { auth, sqlite } = setup({ existing: false, googleOptions: { ...google, admit } })
    const before = snapshot(sqlite)
    const { calls, token } = googleBoundary(
      { email: 'person@example.test', email_verified: true, hd: 'example.test' },
      true,
    )
    const response = await callback(auth)
    expect(calls).toContain('https://www.googleapis.com/oauth2/v3/certs')
    expect(response.headers.get('location')).toBe(`${origin}/login?error=unable_to_get_user_info`)
    expect(snapshot(sqlite)).toEqual(before)
    expect(admit).not.toHaveBeenCalled()
    assertSecret(token)
  })
  it.each([false, true])(
    'never signs up an unknown Google user when public signup is %s',
    async (publicSignup) => {
      const { auth, sqlite } = setup({ existing: false, publicSignup })
      const before = snapshot(sqlite)
      googleBoundary({ email: 'person@example.test', email_verified: true, hd: 'example.test' })
      const response = await callback(auth)
      expect(response.headers.get('location')).toBe(`${origin}/login?error=signup_disabled`)
      expect(snapshot(sqlite)).toEqual(before)
    },
  )

  it('admits a verified new identity with its callback request even when public signup is disabled', async () => {
    const admit = vi.fn(async (_input: { claims: unknown; request: Request }) => true)
    const { auth, sqlite } = setup({
      existing: false,
      publicSignup: false,
      googleOptions: { ...google, admit },
    })
    googleBoundary({ email: 'person@example.test', email_verified: true, hd: 'example.test' })
    const start = await callbackRequest(auth)
    const headers = new Headers(start.headers)
    headers.set('x-test-context', 'callback-context')
    const request = new Request(start, { headers })
    const response = await auth.handler(request)
    expect(response.headers.get('location')).toBe(`${origin}/done`)
    expect(admit).toHaveBeenCalledOnce()
    const input = admit.mock.calls[0]![0]
    expect(input.claims).toEqual({
      sub: 'google-subject',
      email: 'person@example.test',
      email_verified: true,
      hd: 'example.test',
    })
    expect(input.request.url).toBe(request.url)
    expect(input.request.headers.get('x-test-context')).toBe('callback-context')
    const users = rows(sqlite, 'user')
    expect(users).toHaveLength(1)
    expect(users[0]).toMatchObject({ email: 'person@example.test', email_verified: 1 })
    expect(rows(sqlite, 'account')).toMatchObject([
      {
        user_id: users[0]?.id,
        account_id: 'google-subject',
        provider_id: 'google',
        issuer: 'https://accounts.google.com',
        access_token: null,
        refresh_token: null,
        id_token: null,
      },
    ])
    expect(rows(sqlite, 'session')).toMatchObject([{ user_id: users[0]?.id }])
    const cookie = responseCookies(response)
    expect(cookie).toContain('kit_session=')
    const session = await auth.handler(
      new Request(`${origin}/api/auth/get-session`, { headers: { cookie } }),
    )
    expect(session.status).toBe(200)
    expect(await session.json()).toMatchObject({
      user: { id: users[0]?.id, email: 'person@example.test' },
    })
  })

  it('admits an authoritative Gmail identity without a hosted-domain claim', async () => {
    const admit = vi.fn((_input: { claims: unknown; request: Request }) => true)
    const { auth, sqlite } = setup({
      existing: false,
      googleOptions: { ...authoritative, admit },
    })
    googleBoundary({ email: 'person@gmail.com', email_verified: true })
    const response = await callback(auth)
    expect(response.headers.get('location')).toBe(`${origin}/done`)
    expect(admit).toHaveBeenCalledOnce()
    expect(admit.mock.calls[0]![0].claims).toEqual({
      sub: 'google-subject',
      email: 'person@gmail.com',
      email_verified: true,
    })
    expect(rows(sqlite, 'user')).toMatchObject([{ email: 'person@gmail.com', email_verified: 1 }])
    expect(rows(sqlite, 'account')).toHaveLength(1)
    expect(rows(sqlite, 'session')).toHaveLength(1)
  })

  it.each([
    ['false', () => false],
    ['async false', async () => false],
    [
      'throw',
      () => {
        throw new Error('private admission failure')
      },
    ],
    [
      'rejection',
      async () => {
        throw new Error('private admission failure')
      },
    ],
  ])('refuses admission on %s without writes or leaking errors', async (_label, decide) => {
    const spies = ['log', 'warn', 'error', 'debug'].map((level) =>
      vi.spyOn(console, level as 'log' | 'warn' | 'error' | 'debug').mockImplementation(() => {}),
    )
    onTestFinished(() => {
      for (const spy of spies) spy.mockRestore()
    })
    const admit = vi.fn(decide)
    const { auth, sqlite } = setup({ existing: false, googleOptions: { ...google, admit } })
    const before = snapshot(sqlite)
    googleBoundary({ email: 'person@example.test', email_verified: true, hd: 'example.test' })
    const response = await callback(auth)
    const location = new URL(response.headers.get('location')!)
    expect(location.origin + location.pathname).toBe(`${origin}/login`)
    expect(location.searchParams.get('error')).toBe('signup_disabled')
    expect(location.href).not.toContain('private admission failure')
    expect(responseCookies(response)).not.toContain('kit_session=')
    expect(await response.text()).not.toContain('private admission failure')
    expect(JSON.stringify([...response.headers])).not.toContain('private admission failure')
    for (const spy of spies)
      expect(JSON.stringify(spy.mock.calls)).not.toContain('private admission failure')
    expect(admit).toHaveBeenCalledOnce()
    expect(snapshot(sqlite)).toEqual(before)
  })

  it('rolls back the new user if the Google account insert fails', async () => {
    const admit = vi.fn(() => true)
    const { auth, sqlite } = setup({ existing: false, googleOptions: { ...google, admit } })
    sqlite.exec(
      "CREATE TRIGGER reject_google_account BEFORE INSERT ON account WHEN NEW.provider_id = 'google' BEGIN SELECT RAISE(ABORT, 'account insert failed'); END;",
    )
    const before = snapshot(sqlite)
    googleBoundary({ email: 'person@example.test', email_verified: true, hd: 'example.test' })
    const response = await callback(auth)
    expect(new URL(response.headers.get('location')!).searchParams.get('error')).toBe(
      'unable_to_create_user',
    )
    expect(responseCookies(response)).not.toContain('kit_session=')
    expect(admit).toHaveBeenCalledOnce()
    expect(snapshot(sqlite)).toEqual(before)
  })

  it('creates only one identity when concurrent callbacks observe an unknown subject with different emails', async () => {
    let entered = 0
    let release!: () => void
    const rendezvous = new Promise<void>((resolve) => {
      release = resolve
    })
    const admit = vi.fn(async (_input: { claims: { email: string } }) => {
      entered++
      if (entered === 2) release()
      await rendezvous
      return true
    })
    const { auth, makeAuth, sqlite } = setup({
      existing: false,
      googleOptions: { ...google, admit },
    })
    const otherAuth = makeAuth()
    const first = { email: 'first@example.test', email_verified: true, hd: 'example.test' }
    const second = { email: 'second@example.test', email_verified: true, hd: 'example.test' }
    googleBoundary(first, false, { first, second })
    const [firstRequest, secondRequest] = await Promise.all([
      callbackRequest(auth, 'first'),
      callbackRequest(otherAuth, 'second'),
    ])
    const responses = await Promise.all([
      auth.handler(firstRequest),
      otherAuth.handler(secondRequest),
    ])
    expect(admit).toHaveBeenCalledTimes(2)
    expect(admit.mock.calls.map(([input]) => input.claims.email).sort()).toEqual([
      first.email,
      second.email,
    ])
    expect(
      responses.filter((response) => response.headers.get('location') === `${origin}/done`),
    ).toHaveLength(1)
    expect(
      responses.filter((response) => responseCookies(response).includes('kit_session=')),
    ).toHaveLength(1)
    const users = rows(sqlite, 'user')
    expect(users).toHaveLength(1)
    expect([first.email, second.email]).toContain(users[0]?.email)
    expect(rows(sqlite, 'account')).toMatchObject([
      {
        user_id: users[0]?.id,
        account_id: 'google-subject',
        provider_id: 'google',
        issuer: 'https://accounts.google.com',
      },
    ])
    expect(rows(sqlite, 'session')).toMatchObject([{ user_id: users[0]?.id }])
    const winner = users[0]?.email === first.email ? first : second
    googleBoundary(winner)
    const retry = await callback(auth)
    expect(retry.headers.get('location')).toBe(`${origin}/done`)
    expect(responseCookies(retry)).toContain('kit_session=')
    expect(admit).toHaveBeenCalledTimes(2)
    expect(rows(sqlite, 'user')).toHaveLength(1)
    expect(rows(sqlite, 'account')).toHaveLength(1)
    expect(rows(sqlite, 'session')).toHaveLength(2)
  })

  it('does not issue a session to a disabled existing user', async () => {
    const { auth, sqlite } = setup({ disabled: true })
    const before = snapshot(sqlite)
    googleBoundary({ email: 'person@example.test', email_verified: true, hd: 'example.test' })
    const response = await callback(auth)
    expect(response.headers.get('location')).toContain('/login?error=account_inactive')
    expect(snapshot(sqlite)).toEqual(before)
  })

  it('enforces the session guard if the user becomes inactive after the link check', async () => {
    const { auth, sqlite } = setup()
    sqlite.exec(`
      CREATE TRIGGER disable_after_link AFTER INSERT ON account
      BEGIN UPDATE user SET disabled = 1 WHERE id = NEW.user_id; END;
    `)
    const before = snapshot(sqlite)
    googleBoundary({ email: 'person@example.test', email_verified: true, hd: 'example.test' })
    const response = await callback(auth)
    expect(response.headers.get('location')).toContain('/login?error=account_inactive')
    const after = snapshot(sqlite)
    expect(after.user).toEqual([
      {
        ...before.user[0],
        disabled: 1,
        credential_generation: Number(before.user[0]?.credential_generation) + 1,
      },
    ])
    expect(after.account).toHaveLength(1)
    expect(after.account[0]).toMatchObject({
      provider_id: 'google',
      issuer: 'https://accounts.google.com',
      account_id: 'google-subject',
      user_id: 'existing-user',
      access_token: null,
      refresh_token: null,
      id_token: null,
    })
    expect(after.session).toEqual(before.session)
    expect(after.verification).toEqual(before.verification)
  })

  it('refuses a previously linked user after disablement without adding an account or session', async () => {
    const { auth, sqlite } = setup()
    googleBoundary({ email: 'person@example.test', email_verified: true, hd: 'example.test' })
    await callback(auth)
    expect(rows(sqlite, 'account')).toHaveLength(1)
    sqlite.prepare('DELETE FROM session').run()
    sqlite.prepare('UPDATE user SET disabled = 1 WHERE id = ?').run('existing-user')
    const before = snapshot(sqlite)
    const response = await callback(auth)
    expect(response.headers.get('location')).toContain('/login?error=account_inactive')
    expect(snapshot(sqlite)).toEqual(before)
  })

  it('refuses implicit linking to a real unverified password signup', async () => {
    const { auth, sqlite } = setup({ existing: false, publicSignup: true })
    const signup = await post(auth, '/sign-up/email', {
      name: 'Existing User',
      email: 'person@example.test',
      password: 'test-password-123',
    })
    expect(signup.status).toBe(200)
    expect(rows(sqlite, 'user')).toMatchObject([
      { email: 'person@example.test', email_verified: 0 },
    ])
    expect(rows(sqlite, 'account')).toMatchObject([{ provider_id: 'credential' }])
    const before = snapshot(sqlite)
    googleBoundary({ email: 'person@example.test', email_verified: true, hd: 'example.test' })
    const response = await callback(auth)
    expect(response.headers.get('location')).toBe(`${origin}/login?error=account_not_linked`)
    expect(snapshot(sqlite)).toEqual(before)
  })

  it('keeps a credential and Google subject with the same account ID in distinct issuer namespaces', async () => {
    const { auth, sqlite } = setup()
    sqlite
      .prepare(`
      INSERT INTO account (id, account_id, provider_id, issuer, user_id, password, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `)
      .run(
        'credential-id',
        'google-subject',
        'credential',
        'local:credential',
        'existing-user',
        'password-hash',
        Date.now(),
        Date.now(),
      )
    googleBoundary({ email: 'person@example.test', email_verified: true, hd: 'example.test' })
    expect((await callback(auth)).headers.get('location')).toBe(`${origin}/done`)
    expect(rows(sqlite, 'account')).toHaveLength(2)
    expect(rows(sqlite, 'account')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          provider_id: 'credential',
          account_id: 'google-subject',
          issuer: 'local:credential',
        }),
        expect.objectContaining({
          provider_id: 'google',
          account_id: 'google-subject',
          issuer: 'https://accounts.google.com',
        }),
      ]),
    )
  })

  it('refuses changed-email redirect sign-in and both direct routes without modifying any rows', async () => {
    const assertSecret = captureLogs()
    const admit = vi.fn(() => true)
    const { auth, sqlite } = setup({ googleOptions: { ...google, admit } })
    googleBoundary({ email: 'person@example.test', email_verified: true, hd: 'example.test' })
    const initial = await callback(auth)
    expect(initial.headers.get('location')).toBe(`${origin}/done`)
    const cookie = responseCookies(initial)
    expect(cookie).toContain('kit_session=')
    const before = snapshot(sqlite)
    const { token } = googleBoundary({
      email: 'changed@example.test',
      email_verified: true,
      hd: 'example.test',
    })
    const redirect = await callback(auth)
    expect(redirect.headers.get('location')).toContain('/login?error=google_email_mismatch')
    expect(snapshot(sqlite)).toEqual(before)
    for (const path of ['/sign-in/social', '/link-social']) {
      const response = await post(
        auth,
        path,
        {
          provider: 'google',
          idToken: { token },
          callbackURL: `${origin}/done`,
        },
        cookie,
      )
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({ code: 'GOOGLE_REDIRECT_ONLY' })
      expect(snapshot(sqlite)).toEqual(before)
    }
    assertSecret(token)
    expect(admit).not.toHaveBeenCalled()
  })

  it.each([
    ['hosted domain', 'person@example.kest.test', 'example.Kest.test'],
    ['email domain', 'person@example.Kest.test', 'example.kest.test'],
  ])(
    'rejects a non-ASCII raw %s even if case folding matches the allowlist',
    async (_label, email, hd) => {
      const { auth, sqlite } = setup({ allowedDomains: ['example.kest.test'] })
      const before = snapshot(sqlite)
      googleBoundary({ email, email_verified: true, hd })
      expect((await callback(auth)).headers.get('location')).toBe(
        `${origin}/login?error=unable_to_get_user_info`,
      )
      expect(snapshot(sqlite)).toEqual(before)
    },
  )

  it('accepts mixed-case ASCII domain claims', async () => {
    const { auth } = setup({ allowedDomains: ['ExAmPlE.TeSt'] })
    googleBoundary({ email: 'person@EXAMPLE.TEST', email_verified: true, hd: 'ExAmPlE.TeSt' })
    expect((await callback(auth)).headers.get('location')).toBe(`${origin}/done`)
  })

  it('rejects non-ASCII configured domains before case folding', () => {
    expect(() => setup({ allowedDomains: ['example.Kest.test'] })).toThrow(
      'Invalid Google sign-in domain',
    )
  })

  it('does not expose Google sign-in when the option is absent', async () => {
    const { auth, sqlite } = setup({ configured: false, existing: false })
    const calls = googleBoundary({
      email: 'person@example.test',
      email_verified: true,
      hd: 'example.test',
    })
    const callbackResponse = await auth.handler(
      new Request(`${origin}/api/auth/callback/google?code=x&state=y`),
    )
    expect(callbackResponse.status).toBe(302)
    expect(callbackResponse.headers.get('location')).toBe(
      `${origin}/api/auth/error?error=state_mismatch`,
    )
    const signInResponse = await auth.handler(
      new Request(`${origin}/api/auth/sign-in/social`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin },
        body: JSON.stringify({ provider: 'google', callbackURL: `${origin}/done` }),
      }),
    )
    expect(signInResponse.status).toBe(404)
    expect(await signInResponse.json()).toMatchObject({
      code: 'PROVIDER_NOT_FOUND',
      message: 'Provider not found',
    })
    expect(calls.calls).toHaveLength(0)
    expect(rows(sqlite, 'session')).toHaveLength(0)
    expect(rows(sqlite, 'user')).toHaveLength(0)
    expect(rows(sqlite, 'account')).toHaveLength(0)
    expect(rows(sqlite, 'verification')).toHaveLength(0)
  })
})
