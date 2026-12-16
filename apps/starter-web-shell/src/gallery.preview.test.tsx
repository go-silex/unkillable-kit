import { expect, it } from 'vitest'
import { galleryPreviews } from './gallery.preview'
import { identity } from './identity/identity'
import { en } from './messages/en'
import { fr } from './messages/fr'

const preview = (id: string) => galleryPreviews.find((entry) => entry.id === id)!

it('renders each page in the stored locale and mode, then restores the global scope', async () => {
  const before = globalThis.window
  localStorage.setItem(identity.storageKeys.locale, 'en')
  const signIn = await preview('sign-in').render({ locale: 'fr', mode: 'dark' })
  expect(signIn.html).toMatch(/^<!doctype html>\n<html lang="fr" class="dark">/)
  expect(signIn.html).toContain(fr.signInTitle)
  expect(globalThis.window).toBe(before)

  const notFound = await preview('not-found').render({ locale: 'en', mode: 'light' })
  expect(notFound.html).toMatch(/^<!doctype html>\n<html lang="en">/)
  expect(notFound.html).toContain(en.notFoundTitle)
})

it('renders every page without an API or session', async () => {
  for (const entry of galleryPreviews) {
    const { html, identity: resolved } = await entry.render({ locale: 'en', mode: 'light' })
    expect(html).toContain('<div id="root">')
    expect(resolved.displayName).toBe('Starter Web Shell')
  }
})
