/** @vitest-environment node */
/** OpenID bindings beside the other sign-in methods of the real Kit mount. */
import { kitSchemaFiles, readKitSchemaSql } from '@kit/db/kit-schema'
import { createMigratedSqliteD1 } from '@kit/db/testing'
import Database from 'better-sqlite3'
import { describe, expect, it, onTestFinished } from 'vitest'
import { baAccount, baSession, baUser } from '../better-auth-schema'
import { bindOidcSubject, findOidcUser } from '../repos/oidc-bindings'
import { google, loginAddressMount, origin } from '../test/login-address-mount'
import { openOidcSession } from './oidc-sign-in'

const email = 'ada@example.test'
const subject = { issuer: 'https://accounts.google.com', subject: 'google-ada' }
const linked = { sub: subject.subject, email }

function mount(oidcSignIn = true) {
  const sqlite = new Database(':memory:')
  createMigratedSqliteD1(sqlite, onTestFinished)
  const at = (enabled: boolean) =>
    loginAddressMount(sqlite, {
      loginAddresses: null,
      googleOptions: google,
      oidcSignIn: enabled,
    })
  return { sqlite, at, ...at(oidcSignIn) }
}

it('does not take a native Google link for a binding', async () => {
  const kit = mount()
  const ada = await kit.holder(email)
  expect(await kit.googleSignIn(linked)).toEqual({ error: null, userId: ada.id })
  expect(await findOidcUser(kit.db, subject)).toEqual({ status: 'missing' })
  expect(await bindOidcSubject(kit.db, { ...subject, userId: ada.id })).toBe('bound')
})

it('leaves native Google sign-in working for a bound subject, with the option on or off', async () => {
  const kit = mount()
  const ada = await kit.holder(email)
  await bindOidcSubject(kit.db, { ...subject, userId: ada.id })
  expect(await kit.googleSignIn(linked)).toEqual({ error: null, userId: ada.id })
  expect(await kit.at(false).googleSignIn(linked)).toEqual({ error: null, userId: ada.id })
})

it('resolves only the bound subject after native Google links another one', async () => {
  const kit = mount()
  const ada = await kit.holder(email)
  await bindOidcSubject(kit.db, { ...subject, userId: ada.id })
  expect(await kit.googleSignIn({ sub: 'google-other', email })).toEqual({
    error: null,
    userId: ada.id,
  })
  const other = { ...subject, subject: 'google-other' }
  expect(await findOidcUser(kit.db, other)).toEqual({ status: 'missing' })
})

it('keeps the binding when a magic link first verifies the email', async () => {
  const kit = mount()
  const ada = await kit.holder(email, false)
  await bindOidcSubject(kit.db, { ...subject, userId: ada.id })
  expect((await kit.magicLink(email)).userId).toBe(ada.id)
  expect((await kit.passwordSignIn(email)).status).toBe(401)
  expect(await findOidcUser(kit.db, subject)).toEqual({ status: 'active', userId: ada.id })
  const request = new Request(`${origin}/callback`)
  expect(await openOidcSession(kit.auth, request, { ...subject, userId: ada.id })).not.toBeNull()
})

it.each([true, false])(
  'does not count as another method when unlinking the last one (option %s)',
  async (enabled) => {
    const kit = mount(enabled)
    const ada = await kit.holder(email)
    await bindOidcSubject(kit.db, { ...subject, userId: ada.id })
    const accountId = kit.sqlite.prepare('SELECT id FROM account').pluck().get()
    const cookie = await kit.signIn(email)
    const reply = await kit.call('POST', '/unlink-account', { cookie, body: { accountId } })
    expect(reply.status).toBe(400)
    expect((await kit.passwordSignIn(email)).userId).toBe(ada.id)
  },
)

describe('provisioned Users with sign-up closed', () => {
  const refused = { error: 'unable_to_link_account', userId: null }
  const other = { sub: 'google-other', email }

  function provisioned({ oidcSignIn = true, adopted = true, admit = false } = {}) {
    const sqlite = new Database(':memory:')
    onTestFinished(() => {
      sqlite.close()
    })
    sqlite.pragma('foreign_keys = ON')
    for (const file of kitSchemaFiles())
      if (adopted || file !== '0044_oidc_subjects.sql') sqlite.exec(readKitSchemaSql(file))
    const kit = loginAddressMount(sqlite, {
      loginAddresses: null,
      googleOptions: admit ? { ...google, admit: () => true } : google,
      oidcSignIn,
      allowPublicSignup: false,
    })
    const add = (id: string, address: string, emailVerified: boolean) =>
      kit.db.insert(baUser).values({
        id,
        name: 'Synthetic',
        email: address,
        emailVerified,
        createdAt: new Date(0),
        updatedAt: new Date(0),
      })
    const rows = async () => ({
      users: await kit.db.select().from(baUser),
      accounts: await kit.db.select().from(baAccount),
      sessions: await kit.db.select().from(baSession),
    })
    return { ...kit, add, rows }
  }

  it('refuses Google for a subject bound to another User, and writes nothing', async () => {
    const kit = provisioned({ admit: true })
    await kit.add('u-ada', 'former@example.test', true)
    await kit.add('u-bob', email, true)
    await bindOidcSubject(kit.db, { ...subject, userId: 'u-ada' })
    const before = await kit.rows()
    expect(await kit.googleSignIn(linked)).toEqual(refused)
    // An address nobody holds would create an admitted User.
    const created = await kit.googleSignIn({ ...linked, email: 'new@example.test' })
    expect(created.userId).toBeNull()
    expect(created.error).not.toBeNull()
    expect(await kit.rows()).toEqual(before)
  })

  it('refuses to bind a subject Google linked to another User', async () => {
    const kit = provisioned()
    await kit.add('u-ada', 'former@example.test', true)
    await kit.add('u-bob', email, true)
    expect(await kit.googleSignIn(linked)).toEqual({ error: null, userId: 'u-bob' })
    expect(await bindOidcSubject(kit.db, { ...subject, userId: 'u-ada' })).toBe('conflict')
    expect(await findOidcUser(kit.db, subject)).toEqual({ status: 'missing' })
  })

  it.each([true, false])(
    'refuses an email match for a bound User with an unverified email (option %s)',
    async (oidcSignIn) => {
      const kit = provisioned({ oidcSignIn })
      await kit.add('u-ada', email, false)
      await bindOidcSubject(kit.db, { ...subject, userId: 'u-ada' })
      const before = await kit.rows()
      expect(await kit.googleSignIn(other)).toEqual(refused)
      expect(await kit.rows()).toEqual(before)
      // The bound subject itself is not an email match.
      expect(await kit.googleSignIn(linked)).toEqual({ error: null, userId: 'u-ada' })
    },
  )

  it.each([true, false])('links an unbound User as before (set applied: %s)', async (adopted) => {
    const kit = provisioned({ oidcSignIn: false, adopted })
    await kit.add('u-ada', email, false)
    expect(await kit.googleSignIn(other)).toEqual({ error: null, userId: 'u-ada' })
  })

  it('leaves password recovery to a bound User', async () => {
    const kit = provisioned()
    await kit.add('u-ada', email, false)
    await bindOidcSubject(kit.db, { ...subject, userId: 'u-ada' })
    const { mail } = await kit.reset(email)
    const token = new URL(/https:\/\/\S+/.exec(mail[0]!.text)![0]).searchParams.get('token')
    const newPassword = crypto.randomUUID()
    const reply = await kit.call('POST', '/reset-password', { body: { token, newPassword } })
    expect(reply.status).toBe(200)
    expect((await kit.passwordSignIn(email, newPassword)).userId).toBe('u-ada')
    expect(await findOidcUser(kit.db, subject)).toEqual({ status: 'active', userId: 'u-ada' })
  })
})
