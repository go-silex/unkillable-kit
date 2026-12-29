import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Page } from 'playwright-core'

const root = join(import.meta.dirname, '../../..')
const galleryFile = join(root, '.gallery', 'index.html')

function buildGallery() {
  const env: NodeJS.ProcessEnv = {}
  for (const key of ['PATH', 'HOME', 'TMPDIR'] as const) {
    const value = process.env[key]
    if (value) env[key] = value
  }
  const { promise, resolve, reject } = Promise.withResolvers<void>()
  const child = spawn('bun', ['--no-env-file', 'run', 'gallery'], {
    cwd: root,
    env,
    stdio: 'inherit',
  })
  child.once('error', reject)
  child.once('exit', (code) => {
    if (code === 0) resolve()
    else reject(new Error(`bun run gallery exited ${code ?? 'signal'}`))
  })
  return promise
}

/** Build the local gallery, then check fragment recovery in the generated document. */
export async function galleryFragmentJourney(page: Page) {
  await buildGallery()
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
