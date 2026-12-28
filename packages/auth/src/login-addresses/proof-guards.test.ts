/**
 * Who may run the address operations and what one request may cost (ADR-0031 D6, D8): the
 * holder's own fresh browser session, the per-holder and per-address budgets, and sends that
 * fail or are refused without recording anything.
 */
import { createSqliteD1 } from '@kit/db/testing'
import { createEmailPort } from '@kit/email'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AuthEmailPort } from '../auth-email'
import { createBetterAuth } from '../better-auth-factory'
import { hashApiKey } from '../keys'
import { BA_THROTTLE_LIMIT, BA_THROTTLE_WINDOW_MS } from '../repos/ba-throttle'
import { assertRateLimit } from '../repos/rate-limit'
import { loginAddressMount, origin, proofToken, type SentMail } from '../test/login-address-mount'
import {
  applyLoginAddresses,
  storeWithLoginAddresses,
  storeWithoutLoginAddresses,
} from '../test/login-address-stores'
import type { LoginAddressesOption } from './composition'
import { LOGIN_ADDRESS_PROOF_LIMIT } from './plugin'
import type { AddressProofRenderer } from './proof-mail'

afterEach(() => vi.restoreAllMocks())

const failed = { status: 424, body: { code: 'ADDRESS_PROOF_SEND_FAILED' } }

describe('a proof send that fails or is refused', () => {
  it.each([
    [
      'throws',
      async (): Promise<{ ok: boolean; transport: string }> => {
        throw new Error('transport down')
      },
    ],
    ['returns not ok', async () => ({ ok: false, transport: 'test' })],
  ])('records nothing when the port %s, and a retry succeeds', async (_, failing) => {
    const sqlite = storeWithLoginAddresses()
    let broken = true
    const delivered: SentMail[] = []
    const port: AuthEmailPort = {
      async send(input) {
        if (broken) return failing()
        delivered.push(input)
        return { ok: true, transport: 'test' }
      },
    }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const mount = loginAddressMount(sqlite, { port })
    const ada = await mount.holder('ada@example.test')

    expect(await mount.requestAddress(ada.cookie, 'ada.work@example.test')).toMatchObject(failed)
    expect((await mount.list(ada.cookie)).body).toMatchObject({ secondaries: [], pending: null })
    expect(sqlite.prepare('SELECT count(*) AS n FROM login_address_request').get()).toEqual({
      n: 0,
    })
    const logged = warn.mock.calls.map((call) => String(call[0])).join('\n')
    expect(logged).toContain('login_address_proof_send_failed')
    expect(logged).toContain(ada.id)
    expect(logged).not.toContain('example.test')

    broken = false
    expect((await mount.requestAddress(ada.cookie, 'ada.work@example.test')).status).toBe(200)
    // A later failed send neither records its request nor replaces the earlier one.
    broken = true
    expect(await mount.requestAddress(ada.cookie, 'ada.other@example.test')).toMatchObject(failed)
    expect((await mount.list(ada.cookie)).body).toMatchObject({
      pending: { address: 'ada.work@example.test' },
    })
    expect(await mount.prove(ada.cookie, proofToken(delivered[0]))).toMatchObject({ status: 200 })
  })

  it('records nothing for an address the holder verified while its mail was sent', async () => {
    const sqlite = storeWithLoginAddresses()
    const delivered: SentMail[] = []
    let duringSend: (() => Promise<unknown>) | undefined
    const port: AuthEmailPort = {
      async send(input) {
        delivered.push(input)
        await duringSend?.()
        return { ok: true, transport: 'test' }
      },
    }
    const mount = loginAddressMount(sqlite, { port })
    const ada = await mount.holder('ada@example.test')
    const cy = await mount.holder('cy@example.test', false)
    const held = { status: 409, body: { code: 'ADDRESS_ALREADY_HELD' } }

    // A resend of a secondary while the earlier link is confirmed.
    await mount.requestAddress(ada.cookie, 'ada.work@example.test')
    duringSend = () => mount.prove(ada.cookie, proofToken(delivered[0]))
    expect(await mount.requestAddress(ada.cookie, 'ada.work@example.test')).toMatchObject(held)
    expect((await mount.list(ada.cookie)).body).toMatchObject({
      secondaries: [{ address: 'ada.work@example.test' }],
      pending: null,
    })
    // A primary proof request while a magic link verifies the primary.
    duringSend = async () =>
      sqlite.prepare('UPDATE "user" SET email_verified = 1 WHERE id = ?').run(cy.id)
    expect(await mount.requestAddress(cy.cookie, 'cy@example.test')).toMatchObject(held)
    expect((await mount.list(cy.cookie)).body).toMatchObject({ pending: null })
    expect(sqlite.prepare('SELECT count(*) AS n FROM login_address_request').get()).toEqual({
      n: 0,
    })
  })

  it('sends nothing when the request module of the set is missing', async () => {
    const sqlite = storeWithoutLoginAddresses()
    applyLoginAddresses(sqlite)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const mount = loginAddressMount(sqlite)
    const ada = await mount.holder('ada@example.test')
    expect((await mount.requestAddress(ada.cookie, 'ada.work@example.test')).status).toBe(500)
    expect((await mount.list(ada.cookie)).status).toBe(500)
    expect(mount.sent).toEqual([])
  })

  it('the staging transport restricts a proof like any other mail', async () => {
    const sqlite = storeWithLoginAddresses()
    const binding = vi.fn(async (_message: unknown) => ({ messageId: 'mid_1' }))
    const port = createEmailPort({
      transport: 'cf',
      environment: 'staging',
      email: { send: binding },
      from: 'noreply@example.com',
      allowDomains: ['example.test'],
    })
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const mount = loginAddressMount(sqlite, { port })
    const ada = await mount.holder('ada@example.test')
    binding.mockClear()
    expect(await mount.requestAddress(ada.cookie, 'ada@elsewhere.test')).toMatchObject(failed)
    expect((await mount.list(ada.cookie)).body).toMatchObject({ pending: null })
    expect(binding).not.toHaveBeenCalled()
    expect((await mount.requestAddress(ada.cookie, 'ada.work@example.test')).status).toBe(200)
    expect(binding.mock.calls[0]?.[0]).toMatchObject({
      to: 'ada.work@example.test',
      subject: expect.stringMatching(/^\[TEST STAGING\] Confirm your email address/),
    })
  })
})

describe('delivery limits', () => {
  it('spends one budget per holder across sessions and addresses', async () => {
    const mount = loginAddressMount(storeWithLoginAddresses())
    const ada = await mount.holder('ada@example.test')
    const second = await mount.signIn('ada@example.test')
    for (let n = 0; n < LOGIN_ADDRESS_PROOF_LIMIT; n++) {
      const reply = await mount.requestAddress(ada.cookie, `ada.${n}@example.test`)
      expect(reply.status).toBe(200)
    }
    for (const cookie of [ada.cookie, second]) {
      const reply = await mount.requestAddress(cookie, 'ada.more@example.test')
      expect(reply).toMatchObject({ status: 429, body: { code: 'RATE_LIMITED' } })
      expect(Number(reply.headers.get('retry-after'))).toBeGreaterThan(0)
    }
    expect(mount.sent).toHaveLength(LOGIN_ADDRESS_PROOF_LIMIT)
    // Another holder keeps its own budget.
    const bob = await mount.holder('bob@example.test')
    expect((await mount.requestAddress(bob.cookie, 'bob.work@example.test')).status).toBe(200)
  })

  it('shares the e-mail bucket of the requested address with sign-in mail', async () => {
    const mount = loginAddressMount(storeWithLoginAddresses())
    const ada = await mount.holder('ada@example.test')
    const key = `ba-auth-email:${await hashApiKey('shared@example.test')}`
    for (let n = 0; n < BA_THROTTLE_LIMIT; n++) {
      await assertRateLimit(mount.db, key, BA_THROTTLE_LIMIT, BA_THROTTLE_WINDOW_MS)
    }
    const reply = await mount.requestAddress(ada.cookie, 'Shared@example.test')
    expect(reply.status).toBe(429)
    expect(mount.sent).toEqual([])
  })
})

describe('only the holder, in a fresh browser session', () => {
  it('refuses a session that acts for someone else', async () => {
    const sqlite = storeWithLoginAddresses()
    const mount = loginAddressMount(sqlite)
    const ada = await mount.holder('ada@example.test')
    const actor = await mount.holder('actor@example.test')
    await mount.requestAddress(ada.cookie, 'ada.work@example.test')
    const token = proofToken(mount.sent[0])
    const adaSessions = () =>
      sqlite.prepare('SELECT id FROM session WHERE user_id = ?').pluck().all(ada.id) as string[]

    const [impersonated] = adaSessions()
    sqlite.exec(
      "INSERT INTO organization (id, name, slug, created_at) VALUES ('org-1', 'Org', 'org', 0)",
    )
    sqlite
      .prepare(
        "INSERT INTO impersonation_sessions (id, session_id, actor_user_id, subject_user_id, organization_id, mode, created_at) VALUES ('imp-1', ?, ?, ?, 'org-1', 'write', 0)",
      )
      .run(impersonated, actor.id, ada.id)
    const refused = { status: 403, body: { code: 'HOLDER_SESSION_REQUIRED' } }
    expect(await mount.list(ada.cookie)).toMatchObject(refused)
    expect(await mount.requestAddress(ada.cookie, 'ada.other@example.test')).toMatchObject(refused)
    expect(await mount.prove(ada.cookie, token)).toMatchObject(refused)
    expect(await mount.promote(ada.cookie, 'ada.work@example.test')).toMatchObject(refused)

    sqlite.prepare('DELETE FROM impersonation_sessions').run()
    const represented = await mount.signIn('ada@example.test')
    const [, representedId] = adaSessions()
    sqlite
      .prepare(
        "INSERT INTO organization_representation_sessions (id, session_id, app_id, actor_user_id, subject_user_id, organization_id, actor_member_id, subject_member_id, created_at, expires_at, inactivity_ms) VALUES ('rep-1', ?, 'app', ?, ?, 'org-1', 'm-1', 'm-2', 0, ?, 60000)",
      )
      .run(representedId, actor.id, ada.id, Date.now() + 60_000)
    expect(await mount.prove(represented, token)).toMatchObject(refused)
    expect(await mount.promote(represented, 'ada.work@example.test')).toMatchObject(refused)
    expect(mount.sent).toHaveLength(1)
    // The holder's own session still completes the proof.
    expect(await mount.prove(ada.cookie, token)).toMatchObject({ status: 200 })
  })

  it('refuses bearer credentials, absent sessions and disabled Users', async () => {
    const sqlite = storeWithLoginAddresses()
    const mount = loginAddressMount(sqlite)
    const ada = await mount.holder('ada@example.test')
    const bearer = await mount.call('GET', '/login-addresses', {
      cookie: ada.cookie,
      headers: { authorization: 'Bearer synthetic-key' },
    })
    expect(bearer.status).toBe(401)
    const bearerPromotion = await mount.call('POST', '/login-addresses/promote', {
      cookie: ada.cookie,
      body: { email: 'ada@example.test' },
      headers: { authorization: 'Bearer synthetic-key' },
    })
    expect(bearerPromotion.status).toBe(401)
    expect((await mount.call('GET', '/login-addresses')).status).toBe(401)
    sqlite.prepare('UPDATE "user" SET disabled = 1 WHERE id = ?').run(ada.id)
    expect((await mount.requestAddress(ada.cookie, 'ada.work@example.test')).status).toBe(401)
    expect((await mount.promote(ada.cookie, 'ada@example.test')).status).toBe(401)
    expect(mount.sent).toEqual([])
  })

  it('requires a fresh session to request and promote, not to list or prove', async () => {
    const sqlite = storeWithLoginAddresses()
    const mount = loginAddressMount(sqlite)
    const ada = await mount.holder('ada@example.test')
    await mount.requestAddress(ada.cookie, 'ada.work@example.test')
    const token = proofToken(mount.sent[0])
    sqlite.prepare('UPDATE session SET created_at = ?').run(Date.now() - 2 * 86_400_000)
    const stale = { status: 403, body: { code: 'SESSION_NOT_FRESH' } }
    expect(await mount.requestAddress(ada.cookie, 'ada.other@example.test')).toMatchObject(stale)
    expect((await mount.list(ada.cookie)).status).toBe(200)
    expect(await mount.prove(ada.cookie, token)).toMatchObject({ status: 200 })
    // A verified secondary now, yet a stale session cannot make it the primary.
    expect(await mount.promote(ada.cookie, 'ada.work@example.test')).toMatchObject(stale)
    expect(sqlite.prepare('SELECT email FROM "user"').pluck().get()).toBe('ada@example.test')
  })
})

describe('the loginAddresses opt-in at the factory call', () => {
  const base = () => ({
    database: createSqliteD1(storeWithLoginAddresses()),
    secret: 'x'.repeat(40),
    baseURL: origin,
    trustedOrigins: [origin],
  })

  it('cannot be constructed without a mail port', () => {
    expect(() => createBetterAuth({ ...base(), loginAddresses: { enabled: true } })).toThrow(
      'loginAddresses requires emailPort and emailConfig',
    )
  })

  it('refuses a proof renderer that is not a function', () => {
    const port: AuthEmailPort = { send: async () => ({ ok: true, transport: 'test' }) }
    const emailConfig = {
      productName: 'Example',
      fallbackLocale: 'en' as const,
      resolveRecipientLocale: () => undefined,
    }
    expect(() =>
      createBetterAuth({
        ...base(),
        emailPort: port,
        emailConfig,
        loginAddresses: { enabled: true, renderProof: 'template' as never },
      }),
    ).toThrow('loginAddresses.renderProof must be a function when configured')
  })

  it('pins the opt-in and its renderer at the call', async () => {
    const sqlite = storeWithLoginAddresses()
    const option: LoginAddressesOption = {
      enabled: true,
      renderProof: () => ({ subject: 'Pinned', text: 'Pinned', html: '<p>Pinned</p>' }),
    }
    const mount = loginAddressMount(sqlite, { loginAddresses: option })
    // Edits after the call reach neither the operations nor the renderer.
    const later: AddressProofRenderer = () => ({ subject: 'Later', text: 'Later', html: '' })
    Object.assign(option, { enabled: false, renderProof: later })
    const ada = await mount.holder('ada@example.test')
    expect(await mount.requestAddress(ada.cookie, 'ada.work@example.test')).toMatchObject({
      status: 200,
    })
    expect(mount.sent.map((mail) => mail.subject)).toEqual(['Pinned'])
  })
})
