/** @vitest-environment node */
/** OpenID bindings beside the other sign-in methods of the real Kit mount. */
import { createMigratedSqliteD1 } from '@kit/db/testing'
import Database from 'better-sqlite3'
import { expect, it, onTestFinished } from 'vitest'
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

it('counts as prior access when Google first meets an unverified email', async () => {
  const kit = mount()
  const ada = await kit.holder(email, false)
  kit.sqlite.exec('DELETE FROM account; DELETE FROM session')
  await bindOidcSubject(kit.db, { ...subject, userId: ada.id })
  expect(await kit.googleSignIn({ sub: 'google-other', email })).toEqual({
    error: 'account_not_linked',
    userId: null,
  })
})
