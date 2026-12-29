/**
 * Primary selection on the real Kit mount (ADR-0031 D5, D7): the holder's own promotion of a
 * verified secondary, what it refuses, what it leaves alone, and how sign-in, recovery and Google
 * follow it, on a fresh store and on one adopted after history.
 */
import { AppError, ErrorCode, toApiErrorBody } from '@kit/core'
import { readKitSchemaSql } from '@kit/db/kit-schema'
import type Database from 'better-sqlite3'
import { describe, expect, it, vi } from 'vitest'
import {
  google,
  identitySnapshot,
  loginAddressMount,
  proofToken,
  type SentMail,
} from '../test/login-address-mount'
import {
  applyLoginAddresses,
  insertSecondary,
  loginAddressRows,
  storeWithLoginAddresses,
  storeWithoutLoginAddresses,
} from '../test/login-address-stores'

const primary = 'ada@example.test'
const secondary = 'ada.work@example.test'
const notSecondary = { status: 409, body: { code: 'ADDRESS_NOT_SECONDARY' } }
/** The Kit mount's generic 5xx: no cause, table or address. */
const internalError = {
  status: 500,
  body: toApiErrorBody(new AppError(ErrorCode.INTERNAL_ERROR, 'Internal error', 500), 'req_test')
    .body,
}
const failingSwitch =
  'CREATE TRIGGER fail_primary_switch BEFORE UPDATE OF email ON "user" BEGIN SELECT RAISE(ABORT, \'primary switch failed\'); END'

function promotedTo(address: string) {
  return { status: 200, body: { address, kind: 'primary', verified: true } }
}

/** Every row promotion must leave alone: the identity snapshot without the primary itself. */
function untouched(sqlite: Database.Database) {
  const { users, ...rest } = identitySnapshot(sqlite)
  return { ...rest, users: (users as { email: string }[]).map(({ email: _, ...user }) => user) }
}

function primaryOf(sqlite: Database.Database, userId: string) {
  return sqlite.prepare('SELECT email, email_verified FROM "user" WHERE id = ?').get(userId)
}

function userCount(sqlite: Database.Database) {
  return sqlite.prepare('SELECT count(*) FROM "user"').pluck().get()
}

function joinOrganization(sqlite: Database.Database, userId: string) {
  sqlite.exec(
    "INSERT INTO organization (id, name, slug, created_at) VALUES ('org-1', 'Org', 'org', 0)",
  )
  sqlite
    .prepare(
      "INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES ('member-1', 'org-1', ?, 'owner', 0)",
    )
    .run(userId)
}

/** Recipient and purpose of each send; `ordinary` when the send carries no `purpose` at all. */
function deliveries(mail: SentMail[]) {
  return mail.map((message) => [message.to, 'purpose' in message ? message.purpose : 'ordinary'])
}

/** The sign-in and recovery flows of the mount, as an App's users reach them. */
type Flows = {
  passwordSignIn(email: string): Promise<{ userId: string | null }>
  magicLink(email: string): Promise<{ userId: string | null; mail: SentMail[] }>
  reset(email: string): Promise<{ mail: SentMail[] }>
}

/** Each address signs the User in by password and magic link; only `recipient` gets a reset. */
async function expectReachedThrough(
  kit: Flows,
  userId: string,
  addresses: string[],
  recipient: string,
) {
  for (const email of addresses) {
    expect((await kit.passwordSignIn(email)).userId, email).toBe(userId)
    const link = await kit.magicLink(email)
    expect([link.userId, deliveries(link.mail)], email).toEqual([userId, [[email, 'ordinary']]])
    const recovers = email.toLowerCase() === recipient.toLowerCase()
    expect(deliveries((await kit.reset(email)).mail), email).toEqual(
      recovers ? [[recipient, 'recovery']] : [],
    )
  }
}

describe('promotion of a verified secondary', () => {
  it('switches the primary on a fresh store, and every sign-in, reset and Google follow', async () => {
    const sqlite = storeWithLoginAddresses()
    const kit = loginAddressMount(sqlite, { googleOptions: google })
    const ada = await kit.holder(primary, false)
    // The primary's own proof, then a secondary's.
    for (const address of [primary, secondary]) {
      expect((await kit.requestAddress(ada.cookie, address)).status).toBe(200)
      expect((await kit.prove(ada.cookie, proofToken(kit.sent.at(-1)))).status).toBe(200)
    }
    // A Google Account linked through the verified primary, and a membership.
    const linked = { sub: 'ada-google', email: primary }
    expect(await kit.googleSignIn(linked)).toEqual({ error: null, userId: ada.id })
    joinOrganization(sqlite, ada.id)
    // Before the change: both addresses reach Ada, and only the primary gets a reset.
    await expectReachedThrough(kit, ada.id, [primary, secondary], primary)
    const kept = untouched(sqlite)

    expect(await kit.promote(ada.cookie, ' ADA.Work@Example.TEST ')).toMatchObject(
      promotedTo(secondary),
    )
    // Users, Accounts, sessions, memberships and credential generations are as they were.
    expect(untouched(sqlite)).toEqual(kept)
    expect(primaryOf(sqlite, ada.id)).toEqual({ email: secondary, email_verified: 1 })
    expect((await kit.list(ada.cookie)).body).toEqual({
      primary: { address: secondary, verified: true },
      secondaries: [{ address: primary }],
      pending: null,
    })
    expect((await kit.call('GET', '/get-session', { cookie: ada.cookie })).body).toMatchObject({
      user: { id: ada.id, email: secondary },
    })
    await expectReachedThrough(kit, ada.id, [primary, secondary], secondary)
    // The Account linked through the former primary still reaches Ada through either address.
    for (const email of [primary, secondary]) {
      expect(await kit.googleSignIn({ ...linked, email }), email).toEqual({
        error: null,
        userId: ada.id,
      })
    }

    // And back again.
    const before = untouched(sqlite)
    expect(await kit.promote(ada.cookie, primary)).toMatchObject(promotedTo(primary))
    expect(untouched(sqlite)).toEqual(before)
    expect((await kit.list(ada.cookie)).body).toEqual({
      primary: { address: primary, verified: true },
      secondaries: [{ address: secondary }],
      pending: null,
    })
    await expectReachedThrough(kit, ada.id, [secondary, primary], primary)
    expect(await kit.googleSignIn({ ...linked, email: secondary })).toEqual({
      error: null,
      userId: ada.id,
    })
    expect(userCount(sqlite)).toBe(1)
    const googleAccounts = "SELECT count(*) FROM account WHERE provider_id = 'google'"
    expect(sqlite.prepare(googleAccounts).pluck().get()).toBe(1)
  })

  it('keeps an adopted primary stored in another spelling as the address it was held as', async () => {
    const sqlite = storeWithoutLoginAddresses()
    const history = loginAddressMount(sqlite, { loginAddresses: null, googleOptions: google })
    const ada = await history.holder(primary)
    const linked = { sub: 'ada-google', email: primary }
    expect(await history.googleSignIn(linked)).toEqual({ error: null, userId: ada.id })
    // As an App's own write may have stored it before adoption.
    sqlite.prepare('UPDATE "user" SET email = ? WHERE id = ?').run('Ada@Example.test', ada.id)
    joinOrganization(sqlite, ada.id)
    applyLoginAddresses(sqlite)
    sqlite.exec(readKitSchemaSql('0037_login_address_requests.sql'))

    const kit = loginAddressMount(sqlite, { googleOptions: google })
    // The session signed in before adoption manages addresses.
    expect((await kit.requestAddress(ada.cookie, secondary)).status).toBe(200)
    expect((await kit.prove(ada.cookie, proofToken(kit.sent.at(-1)))).status).toBe(200)
    // Before the change: every spelling and the secondary reach Ada; a reset named by any spelling
    // of the primary goes to it as stored.
    const stored = 'Ada@Example.test'
    await expectReachedThrough(kit, ada.id, [stored, primary, secondary], stored)
    const kept = untouched(sqlite)
    expect(await kit.promote(ada.cookie, secondary)).toMatchObject(promotedTo(secondary))
    expect(untouched(sqlite)).toEqual(kept)
    expect(loginAddressRows(sqlite)).toEqual([
      { address: secondary, user_id: ada.id, kind: 'primary' },
      { address: primary, user_id: ada.id, kind: 'secondary' },
    ])
    expect((await kit.list(ada.cookie)).body).toEqual({
      primary: { address: secondary, verified: true },
      secondaries: [{ address: primary }],
      pending: null,
    })
    await expectReachedThrough(kit, ada.id, ['Ada@Example.test', primary, secondary], secondary)
    expect(await kit.googleSignIn(linked)).toEqual({ error: null, userId: ada.id })

    // Promoted back, the primary is stored in its normalized form.
    const before = untouched(sqlite)
    expect(await kit.promote(ada.cookie, 'Ada@Example.test')).toMatchObject(promotedTo(primary))
    expect(untouched(sqlite)).toEqual(before)
    expect(primaryOf(sqlite, ada.id)).toEqual({ email: primary, email_verified: 1 })
    expect(loginAddressRows(sqlite)).toEqual([
      { address: secondary, user_id: ada.id, kind: 'secondary' },
      { address: primary, user_id: ada.id, kind: 'primary' },
    ])
    expect(await kit.googleSignIn(linked)).toEqual({ error: null, userId: ada.id })
    expect(userCount(sqlite)).toBe(1)
  })

  it('keeps an apostrophe and tag address on every flow, before and after the switch', async () => {
    const sqlite = storeWithLoginAddresses()
    const kit = loginAddressMount(sqlite)
    const ada = await kit.holder(primary)
    const tagged = "o'hara+tag@example.test"
    expect((await kit.requestAddress(ada.cookie, " O'Hara+Tag@Example.TEST ")).status).toBe(200)
    expect((await kit.prove(ada.cookie, proofToken(kit.sent.at(-1)))).status).toBe(200)
    await expectReachedThrough(kit, ada.id, [primary, tagged], primary)
    const kept = untouched(sqlite)

    expect(await kit.promote(ada.cookie, tagged)).toMatchObject(promotedTo(tagged))
    expect(untouched(sqlite)).toEqual(kept)
    expect(primaryOf(sqlite, ada.id)).toEqual({ email: tagged, email_verified: 1 })
    await expectReachedThrough(kit, ada.id, [primary, tagged], tagged)
  })
})

describe('what promotion refuses', () => {
  it('anything but a verified secondary of the holder, saying nothing of other holders', async () => {
    const sqlite = storeWithLoginAddresses()
    const kit = loginAddressMount(sqlite)
    const ada = await kit.holder(primary)
    const bob = await kit.holder('bob@example.test')
    insertSecondary(sqlite, bob.id, 'bob.work@example.test')
    // Held, but outside the syntax a new login address must have: it stays held.
    insertSecondary(sqlite, ada.id, 'ada/work@example.test')
    expect((await kit.requestAddress(ada.cookie, 'ada.next@example.test')).status).toBe(200)
    const rows = loginAddressRows(sqlite)
    const kept = identitySnapshot(sqlite)
    const mails = kit.sent.length

    const bodies = new Set<string>()
    for (const email of [
      primary,
      'ADA@example.test',
      'ada.next@example.test',
      'nobody@example.test',
      'bob@example.test',
      'bob.work@example.test',
    ]) {
      const reply = await kit.promote(ada.cookie, email)
      expect(reply, email).toMatchObject(notSecondary)
      bodies.add(JSON.stringify(reply.body))
    }
    // Another User's address and nobody's get the same answer (D6).
    expect(bodies.size).toBe(1)
    for (const email of [
      '',
      '   ',
      'ada@exämple.test',
      'ada\u0000@example.test',
      'not-an-email',
      'ada/work@example.test',
      'ada=work@example.test',
    ]) {
      expect(await kit.promote(ada.cookie, email), JSON.stringify(email)).toMatchObject({
        status: 400,
        body: { code: 'ADDRESS_INVALID' },
      })
    }
    expect(loginAddressRows(sqlite)).toEqual(rows)
    expect(identitySnapshot(sqlite)).toEqual(kept)
    expect(kit.sent).toHaveLength(mails)
    expect((await kit.list(ada.cookie)).body).toMatchObject({
      pending: { address: 'ada.next@example.test' },
    })
  })

  it('a secondary while the primary is unverified', async () => {
    const sqlite = storeWithLoginAddresses()
    const kit = loginAddressMount(sqlite)
    const carol = await kit.holder('carol@example.test', false)
    insertSecondary(sqlite, carol.id, 'carol.work@example.test')
    const rows = loginAddressRows(sqlite)

    expect(await kit.promote(carol.cookie, 'carol.work@example.test')).toMatchObject({
      status: 403,
      body: { code: 'PRIMARY_NOT_VERIFIED' },
    })
    expect(loginAddressRows(sqlite)).toEqual(rows)
    expect(primaryOf(sqlite, carol.id)).toEqual({ email: 'carol@example.test', email_verified: 0 })
  })

  it('anything when the address store cannot be read', async () => {
    const sqlite = storeWithoutLoginAddresses()
    const ada = await loginAddressMount(sqlite, { loginAddresses: null }).holder(primary)
    const kit = loginAddressMount(sqlite)

    expect(await kit.promote(ada.cookie, secondary)).toMatchObject(internalError)
    expect(primaryOf(sqlite, ada.id)).toEqual({ email: primary, email_verified: 1 })
  })

  it('a verified secondary while the request module of the set is missing', async () => {
    const sqlite = storeWithoutLoginAddresses()
    applyLoginAddresses(sqlite)
    const ada = await loginAddressMount(sqlite, { loginAddresses: null }).holder(primary)
    insertSecondary(sqlite, ada.id, secondary)
    const rows = loginAddressRows(sqlite)
    const kept = identitySnapshot(sqlite)
    const kit = loginAddressMount(sqlite)

    // An incomplete set is not in force: no part of the lifecycle runs on it (D9, D10).
    const refused = await kit.promote(ada.cookie, secondary)
    expect({ status: refused.status, body: refused.body }).toEqual(internalError)
    expect(loginAddressRows(sqlite)).toEqual(rows)
    expect(identitySnapshot(sqlite)).toEqual(kept)
    expect(primaryOf(sqlite, ada.id)).toEqual({ email: primary, email_verified: 1 })

    // The same secondary is promoted once the set is complete.
    sqlite.exec(readKitSchemaSql('0037_login_address_requests.sql'))
    expect(await kit.promote(ada.cookie, secondary)).toMatchObject(promotedTo(secondary))
  })
})

describe('promotion as one write', () => {
  it('rolls the demotion back when the primary switch fails', async () => {
    const sqlite = storeWithLoginAddresses()
    const kit = loginAddressMount(sqlite)
    const ada = await kit.holder(primary)
    insertSecondary(sqlite, ada.id, secondary)
    // Reached only once the demotion changed a row: the switch is guarded by `changes()`.
    sqlite.exec(failingSwitch)
    const rows = loginAddressRows(sqlite)
    const kept = identitySnapshot(sqlite)

    const failed = await kit.promote(ada.cookie, secondary)
    expect(failed.status).toBe(500)
    expect(JSON.stringify(failed.body)).not.toContain('primary switch failed')
    expect(loginAddressRows(sqlite)).toEqual(rows)
    expect(identitySnapshot(sqlite)).toEqual(kept)

    sqlite.exec('DROP TRIGGER fail_primary_switch')
    expect(await kit.promote(ada.cookie, secondary)).toMatchObject(promotedTo(secondary))
  })

  it('lets the later of competing promotions decide, leaving one primary', async () => {
    const sqlite = storeWithLoginAddresses()
    const kit = loginAddressMount(sqlite)
    const ada = await kit.holder(primary)
    const home = 'ada.home@example.test'
    insertSecondary(sqlite, ada.id, secondary)
    insertSecondary(sqlite, ada.id, home)
    const other = await kit.signIn(primary)
    const expectOnePrimary = () => {
      const rows = loginAddressRows(sqlite)
      const primaries = rows.filter((row) => row.kind === 'primary')
      expect(primaries).toHaveLength(1)
      expect(primaryOf(sqlite, ada.id)).toEqual({ email: primaries[0]!.address, email_verified: 1 })
      expect(rows.map((row) => [row.address, row.user_id])).toEqual(
        [home, secondary, primary].map((address) => [address, ada.id]),
      )
      return primaries[0]!.address
    }

    // Two promotions of one address: the later finds it the primary already.
    const same = await Promise.all([
      kit.promote(ada.cookie, secondary),
      kit.promote(other, secondary),
    ])
    expect(same.map((reply) => reply.status).sort()).toEqual([200, 409])
    expect(expectOnePrimary()).toBe(secondary)
    // Two promotions of different addresses both commit; the later one decides.
    const different = await Promise.all([
      kit.promote(ada.cookie, home),
      kit.promote(other, primary),
    ])
    expect(different.map((reply) => reply.status)).toEqual([200, 200])
    expect([home, primary]).toContain(expectOnePrimary())
  })
})

describe('Google through login addresses (D7)', () => {
  it('links and creates nothing for an address held as anything but its primary', async () => {
    const sqlite = storeWithLoginAddresses()
    const admit = vi.fn(() => true)
    const kit = loginAddressMount(sqlite, { googleOptions: { ...google, admit } })
    const ada = await kit.holder(primary)
    insertSecondary(sqlite, ada.id, secondary)
    const bob = await kit.holder('bob@example.test')
    sqlite.prepare('UPDATE "user" SET email = ? WHERE id = ?').run('Bob@Example.test', bob.id)
    const kept = identitySnapshot(sqlite)

    // A secondary, and a primary stored in another spelling than Google's lower-cased e-mail.
    for (const email of [secondary, 'bob@example.test']) {
      expect(await kit.googleSignIn({ sub: `google-${email}`, email }), email).toEqual({
        error: 'account_not_linked',
        userId: null,
      })
    }
    expect(admit).not.toHaveBeenCalled()
    expect(identitySnapshot(sqlite)).toEqual(kept)

    // A primary as stored still links, and an address nobody holds is admitted as before.
    expect(await kit.googleSignIn({ sub: 'ada-google', email: primary })).toEqual({
      error: null,
      userId: ada.id,
    })
    const carol = await kit.googleSignIn({ sub: 'carol-google', email: 'carol@example.test' })
    expect(carol.error).toBeNull()
    expect(carol.userId).not.toBeNull()
    expect(admit).toHaveBeenCalledOnce()
  })

  it("never lets a linked Account reach its User through another User's address", async () => {
    const sqlite = storeWithLoginAddresses()
    const kit = loginAddressMount(sqlite, { googleOptions: google })
    const ada = await kit.holder(primary)
    const linked = { sub: 'ada-google', email: primary }
    expect(await kit.googleSignIn(linked)).toEqual({ error: null, userId: ada.id })
    const bob = await kit.holder('bob@example.test')
    insertSecondary(sqlite, bob.id, 'bob.work@example.test')
    const kept = identitySnapshot(sqlite)

    for (const email of ['bob@example.test', 'bob.work@example.test', 'ada.next@example.test']) {
      expect(await kit.googleSignIn({ ...linked, email }), email).toEqual({
        error: 'google_email_mismatch',
        userId: null,
      })
    }
    expect(identitySnapshot(sqlite)).toEqual(kept)
  })

  it('keeps a linked Account reaching its User whichever statement a promotion precedes', async () => {
    const sqlite = storeWithLoginAddresses()
    // Numbers the single statements of a sign-in; the promotion runs before statement `at`.
    const run = { counting: false, executed: 0, at: 0 }
    let promote: (() => Promise<unknown>) | undefined
    const promotions: unknown[] = []
    const kit = loginAddressMount(sqlite, {
      googleOptions: google,
      beforeExecute: async () => {
        if (!run.counting) return
        run.executed++
        if (run.executed !== run.at || !promote) return
        const promotion = promote
        promote = undefined
        run.counting = false
        promotions.push(await promotion())
        run.counting = true
      },
    })
    const ada = await kit.holder(primary)
    const signedIn = { error: null, userId: ada.id }
    const linkedThrough = (email: string) => kit.googleSignIn({ sub: 'ada-google', email })
    expect(await linkedThrough(primary)).toEqual(signedIn)
    insertSecondary(sqlite, ada.id, secondary)
    const { accounts, members } = identitySnapshot(sqlite)

    // The linked e-mail is a verified secondary when the sign-in starts.
    run.counting = true
    expect(await linkedThrough(secondary)).toEqual(signedIn)
    run.counting = false
    const statements = run.executed
    expect(statements).toBeGreaterThan(0)

    // Promoted before each statement in turn, it is verified and Ada's throughout.
    let [claimed, held] = [secondary, primary]
    let cookie = ada.cookie
    for (let at = 1; at <= statements; at++) {
      // A session has a request budget: the holder signs in again, as a person would.
      if (at % 10 === 0) cookie = await kit.signIn(held)
      Object.assign(run, { counting: true, executed: 0, at })
      promote = () => kit.promote(cookie, claimed)
      expect(await linkedThrough(claimed), `before statement ${at}`).toEqual(signedIn)
      run.counting = false
      expect(promote, `before statement ${at}`).toBeUndefined()
      expect(primaryOf(sqlite, ada.id)).toEqual({ email: claimed, email_verified: 1 })
      ;[claimed, held] = [held, claimed]
    }
    expect(promotions).toMatchObject(Array.from({ length: statements }, () => ({ status: 200 })))
    expect(identitySnapshot(sqlite)).toMatchObject({ accounts, members })
    expect(userCount(sqlite)).toBe(1)
  })

  it('matches a linked primary as without the opt-in, never by its normalized form', async () => {
    const sqlite = storeWithoutLoginAddresses()
    const history = loginAddressMount(sqlite, { loginAddresses: null, googleOptions: google })
    const ada = await history.holder(primary)
    const linked = { sub: 'ada-google', email: primary }
    expect(await history.googleSignIn(linked)).toEqual({ error: null, userId: ada.id })
    // Verified, and stored with surrounding spaces by an App's own write before adoption.
    sqlite.prepare('UPDATE "user" SET email = ? WHERE id = ?').run(` ${primary} `, ada.id)
    const mismatch = { error: 'google_email_mismatch', userId: null }
    expect(await history.googleSignIn(linked)).toEqual(mismatch)
    applyLoginAddresses(sqlite)
    sqlite.exec(readKitSchemaSql('0037_login_address_requests.sql'))
    const kit = loginAddressMount(sqlite, { googleOptions: google })
    const kept = identitySnapshot(sqlite)

    // Held as Ada's primary in its normalized form, the address gains no Google sign-in.
    expect(loginAddressRows(sqlite)).toEqual([
      { address: primary, user_id: ada.id, kind: 'primary' },
    ])
    expect(await kit.googleSignIn(linked)).toEqual(mismatch)
    expect(identitySnapshot(sqlite)).toEqual(kept)

    // A verified secondary of Ada keeps the link, and so does the primary's usual spelling.
    insertSecondary(sqlite, ada.id, secondary)
    expect(await kit.googleSignIn({ ...linked, email: secondary })).toEqual({
      error: null,
      userId: ada.id,
    })
    sqlite.prepare('UPDATE "user" SET email = ? WHERE id = ?').run('Ada@Example.test', ada.id)
    expect(await kit.googleSignIn(linked)).toEqual({ error: null, userId: ada.id })
    expect(userCount(sqlite)).toBe(1)
  })

  it('refuses a new Google identity when the address store cannot be read', async () => {
    const sqlite = storeWithoutLoginAddresses()
    const admit = vi.fn(() => true)
    const kit = loginAddressMount(sqlite, { googleOptions: { ...google, admit } })
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(await kit.googleSignIn({ sub: 'new-google', email: 'new@example.test' })).toEqual({
        error: 'internal_server_error',
        userId: null,
      })
    } finally {
      logged.mockRestore()
    }
    expect(admit).not.toHaveBeenCalled()
    expect(userCount(sqlite)).toBe(0)
  })

  it('keeps Google unchanged without the opt-in', async () => {
    const sqlite = storeWithLoginAddresses()
    const admit = vi.fn(() => true)
    const kit = loginAddressMount(sqlite, {
      loginAddresses: null,
      googleOptions: { ...google, admit },
    })
    const ada = await kit.holder(primary)
    const linked = { sub: 'ada-google', email: primary }
    expect(await kit.googleSignIn(linked)).toEqual({ error: null, userId: ada.id })
    insertSecondary(sqlite, ada.id, secondary)

    expect(await kit.googleSignIn({ ...linked, email: secondary })).toEqual({
      error: 'google_email_mismatch',
      userId: null,
    })
    expect(await kit.googleSignIn({ sub: 'other-google', email: secondary })).toEqual({
      error: 'unable_to_create_user',
      userId: null,
    })
    expect(admit).toHaveBeenCalledOnce()
    expect(userCount(sqlite)).toBe(1)
  })
})
