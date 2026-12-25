import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { appSurfaces, collectCheckout, collectGallery, variantKey } from './collect.ts'
import type { PreviewSelection } from './contract.ts'
import { galleryDocument } from './document.ts'
import './guidance.test.ts'
import { kitSurfaces } from './kit-surfaces.ts'
import { writeGallery } from './output.ts'

const root = resolve(import.meta.dirname, '../../..')
const nonce = /nonce="[^"]*"|nonce-[^;'"]*/g
const withoutNonce = (html: string) => html.replace(nonce, 'nonce')

// C1: loading previews makes no request and needs no account, server, database or credential.
const realFetch = globalThis.fetch
let requests = 0
globalThis.fetch = (() => {
  requests++
  throw new Error('previews must not make requests')
}) as unknown as typeof fetch
const env = { ...process.env }
for (const key of Object.keys(process.env))
  if (!/^(PATH|HOME|TMPDIR)$/.test(key)) delete process.env[key]

// A Product checkout without the Example App: only the starter Apps it carries are loaded.
const product = mkdtempSync(join(tmpdir(), 'kit-gallery-'))
try {
  mkdirSync(join(product, 'apps'))
  const carried = ['starter-api', 'starter-web-shell'].filter((app) =>
    existsSync(join(root, 'apps', app)),
  )
  for (const app of carried) symlinkSync(join(root, 'apps', app), join(product, 'apps', app))
  const data = await collectCheckout(product)
  assert.equal(requests, 0)
  assert.deepEqual(
    [...new Set(data.entries.map(({ owner }) => owner))],
    ['Kit', ...carried.map((app) => `apps/${app}`)],
  )
  const groups = new Set(data.entries.map(({ group }) => group))
  for (const group of ['MCP consent', 'MCP local errors', 'Transactional email'])
    assert.ok(groups.has(group), group)
  if (carried.includes('starter-api')) assert.ok(groups.has('Maintenance'))
  if (carried.includes('starter-web-shell')) assert.ok(groups.has('Web shell'))

  // C2: every variant exists, email has its plain text, and neutral use is reported.
  for (const entry of data.entries) {
    for (const locale of ['en', 'fr'] as const)
      for (const mode of entry.modes)
        for (const { id: context } of entry.contexts) {
          const variant = entry.variants[variantKey({ locale, mode, context })]
          assert.ok(variant, `${entry.id} ${locale}/${mode}/${context}`)
          assert.match(data.documents[variant.html]!, /^<!doctype html>/i)
          assert.equal(variant.text !== undefined, entry.group === 'Transactional email')
          const sources = Object.values(data.resolutions[variant.resolution!]!.identity.provenance)
          if (context === 'neutral') assert.ok(sources.every((source) => source === 'neutral'))
          if (context === 'product') assert.ok(sources.includes('document'))
        }
  }
  const magic = data.entries.find(({ id }) => id === 'email-magic-link')!
  assert.match(data.documents[magic.variants['fr/light/handout']!.text!]!, /^Subject: /)

  // The local document is static and refuses requests and form submission in every preview.
  const html = galleryDocument(data)
  assert.doesNotMatch(html, /<script[^>]+src=|<link[^>]+href=/i)
  assert.equal(html.match(/<\/script>/g)?.length, 2)
  assert.match(html, /default-src 'none'[^"]*form-action 'none'/)
  assert.match(html, /setAttribute\(["']sandbox["'], ["']allow-scripts["']\)/)
} finally {
  rmSync(product, { recursive: true, force: true })
  globalThis.fetch = realFetch
  Object.assign(process.env, env)
}

// C3: a preview is the production renderer's output for the same input, not a copy.
const selection: PreviewSelection = { locale: 'fr', mode: 'dark', context: 'handout' }
const preview = await collectGallery([['Kit', kitSurfaces]])
const consent = preview.entries.find(({ id }) => id === 'consent')!
const consentHtml = preview.documents[consent.variants[variantKey(selection)]!.html]!
const hosted = (file: string) =>
  new URL(`../../../packages/mcp/src/hosted/${file}`, import.meta.url)
const { consentResponse } = await import(hosted('consent.ts').href)
const { snapshotPresentation } = await import(hosted('presentation.ts').href)
const { SYNTHETIC_IDENTITY } = await import('./kit-surfaces.ts')
const served: Response = consentResponse({
  clientName: 'Synthetic MCP client',
  clientId: 'client_synthetic_01',
  redirectUri: 'https://client.example.test/callback',
  email: 'ada@example.test',
  csrf: 'synthetic-csrf',
  cookie: 'synthetic=preview',
  locale: 'fr',
  presentation: snapshotPresentation({
    locale: 'fr',
    visualIdentity: { document: SYNTHETIC_IDENTITY, context: 'handout' },
  }),
})
assert.equal(withoutNonce(consentHtml), withoutNonce(await served.text()))

if (existsSync(join(root, 'apps/starter-api'))) {
  const [, previews] = (await appSurfaces(root)).find(([owner]) => owner === 'apps/starter-api')!
  const unscheduled = previews.find(({ id }) => id === 'maintenance-unscheduled')!
  const { html } = await unscheduled.render({ locale: 'en', mode: 'dark', context: 'default' })
  const worker = await import(join(root, 'apps/starter-api/src/maintenance/worker.ts'))
  const response: Response = await worker.default.fetch(
    new Request('https://app.example.test/', {
      headers: {
        accept: 'text/html',
        'accept-language': 'en',
        'sec-ch-prefers-color-scheme': '"dark"',
      },
    }),
    { MAINTENANCE_MODE: 'on', WEB_HOST: 'app.example.test' },
  )
  assert.equal(response.status, 503)
  assert.equal(withoutNonce(html), withoutNonce(await response.text()))
}
// The gallery replaces only a page it wrote; another file at its path stays untouched.
const output = mkdtempSync(join(tmpdir(), 'kit-gallery-out-'))
try {
  const page = join(output, '.gallery', 'index.html')
  writeGallery(page, galleryDocument({ documents: [], resolutions: [], entries: [] }))
  writeGallery(page, '<!doctype html><title>Rebuilt</title><!-- gallery -->')
  assert.throws(() => writeGallery(page, 'again'), /not a surface gallery/)
  writeFileSync(page, '<!doctype html><title>Site</title>')
  assert.throws(() => writeGallery(page, galleryDocument(preview)), /not a surface gallery/)
  assert.equal(readFileSync(page, 'utf8'), '<!doctype html><title>Site</title>')
} finally {
  rmSync(output, { recursive: true, force: true })
}
console.log('gallery: previews match their production renderers; no request, state or Example App')
