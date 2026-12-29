import assert from 'node:assert/strict'
import { mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Page } from 'playwright-core'

/** Read the real gallery from a private file, never the developer's .gallery build. */
export async function galleryFragmentJourney(page: Page) {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'kit-gallery-'))
  const galleryFile = join(dir.path, 'index.html')
  const { PATH, HOME, TMPDIR } = process.env
  const build = Bun.spawn([process.execPath, '--no-env-file', 'run', 'gallery', '--html'], {
    cwd: join(import.meta.dirname, '../../..'),
    env: { PATH, HOME, TMPDIR },
    stdout: Bun.file(galleryFile),
    stderr: 'inherit',
  })
  assert.equal(await build.exited, 0, 'bun run gallery --html')
  await page.goto(`${pathToFileURL(galleryFile).href}#locale=de&viewport=999`)
  const frame = page.locator('iframe')
  await frame.waitFor()
  assert.equal(await frame.evaluate((node) => node.clientWidth), 390)
  const preview = page.frameLocator('iframe')
  await preview.getByRole('heading', { name: 'Authorize MCP client', exact: true }).waitFor()
  assert.equal(await preview.getByRole('heading', { name: 'Autoriser le client MCP' }).count(), 0)

  await page.evaluate(() => {
    document.documentElement.dataset.galleryDocument = 'same'
    location.hash = 'surface=email-magic-link&locale=fr&viewport=768&format=text'
  })
  assert.equal(await page.locator('html').getAttribute('data-gallery-document'), 'same')
  const text = page.locator('pre')
  await text.waitFor()
  assert.equal(await page.locator('iframe').count(), 0)
  const body = await text.innerText()
  assert.match(body, /Connexion — Synthetic Product/)
  assert.match(body, /Vous avez demandé un lien de connexion pour Synthetic Product/)
  assert.doesNotMatch(body, /You requested a sign-in link/)
  assert.equal(await text.evaluate((node) => getComputedStyle(node).width), '768px')
  console.log('  PASS: invalid gallery fragment recovers, then same-document French text')
}
