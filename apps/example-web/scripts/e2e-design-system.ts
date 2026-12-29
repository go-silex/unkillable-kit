/** Real browser smoke; E2E_FULL=1 also exercises seeded tenancy and task journeys. */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type APIResponse,
  type BrowserContext,
  chromium,
  type Page,
  type Request,
  type Response,
} from 'playwright-core'
import { matchesApiRequest, observeBrowserErrors } from './e2e-browser-errors'
import { compositionJourney } from './e2e-composition'
import { galleryFragmentJourney } from './e2e-gallery-fragment'
import { galleryOverlays } from './e2e-gallery-overlays'
import { surfacesJourney } from './e2e-surfaces'

const BASE = process.env.E2E_BASE_URL ?? 'http://127.0.0.1:5173'
const API = process.env.E2E_API_URL ?? 'http://127.0.0.1:8787'
const FULL = process.env.E2E_FULL === '1'
const COMPOSITION_ONLY = process.env.E2E_COMPOSITION_ONLY === '1'
const API_ORIGINS = FULL ? [API] : [API, BASE]
const contexts: { context: BrowserContext; page: Page; name: string; assertClean: () => void }[] =
  []

function browserApiResponse(response: Response, path: string, method: string) {
  return matchesApiRequest(response.request(), API_ORIGINS, path, method)
}

async function pollHttpOk(url: string) {
  const deadline = Date.now() + 30_000
  let last = 'not started'
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(2_000) })
      if (response.status < 500) return
      last = `HTTP ${response.status}`
    } catch (error) {
      last = String(error)
    }
    const { promise, resolve } = Promise.withResolvers<void>()
    setTimeout(resolve, 500)
    await promise
  }
  throw new Error(`Health poll timeout (${url}): ${last}`)
}

await pollHttpOk(`${API}/health`)
await pollHttpOk(BASE)
const browser = await chromium.launch({
  headless: true,
  ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}),
  args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
})

async function newJourney(name: string) {
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 } })
  await context.tracing.start({ screenshots: true, snapshots: true, sources: true })
  // Choose a deterministic supported locale without changing application behavior.
  // Only the App document: sandboxed preview frames have no storage.
  await context.addInitScript(() => {
    if (window === window.top) localStorage.setItem('kit.locale', 'en')
  })
  const page = await context.newPage()
  contexts.push({ context, page, name, assertClean: observeBrowserErrors(page, name, API_ORIGINS) })
  page.setDefaultTimeout(15_000)
  return { context, page }
}

async function login(page: Page, context: BrowserContext, email: string) {
  await page.goto(`${BASE}/login`)
  await page.getByLabel('Email', { exact: true }).fill(email)
  // Traces record network bodies. Never accept non-fixture credentials here.
  await page.getByLabel('Password', { exact: true }).fill('demo-password-change-me')
  const [signIn, profile] = await Promise.all([
    page.waitForResponse((response) =>
      browserApiResponse(response, '/api/auth/sign-in/email', 'POST'),
    ),
    page.waitForResponse(
      (response) => browserApiResponse(response, '/api/me', 'GET') && response.ok(),
    ),
    page.getByRole('button', { name: 'Sign in', exact: true }).click(),
  ])
  assert.equal(signIn.status(), 200, 'sign-in response')
  assert.equal((await profile.json()).email, email, 'the browser read its authenticated profile')
  await page.waitForURL(/\/(app|admin)(?:\/|$)/)
  const cookies = await context.cookies(FULL ? API : [API, BASE])
  assert.ok(
    cookies.some((cookie) => cookie.name === 'kit_session' && cookie.httpOnly && cookie.value),
    'HttpOnly session cookie',
  )
  const [reloaded] = await Promise.all([
    page.waitForResponse((response) => browserApiResponse(response, '/api/me', 'GET')),
    page.reload(),
  ])
  assert.equal(reloaded.status(), 200, 'the browser session survives reload')
  assert.equal((await reloaded.json()).email, email)
  await page.waitForURL(/\/(app|admin)(?:\/|$)/)
}

async function designSystem() {
  await galleryFragmentJourney((await newJourney('gallery-fragment')).page)
  const { page, context } = await newJourney('design-system')
  await login(page, context, 'demo@kit.local')
  console.log('  PASS: form login and HttpOnly session across reload')
  await page.goto(`${BASE}/admin/design-system#overlays`)
  await galleryOverlays(page)
  await page.goto(`${BASE}/admin/design-system#composition`)
  await compositionJourney(page)
  await page.goto(`${BASE}/admin/design-system#surfaces`)
  await surfacesJourney(page)
}

async function compositionAccess() {
  const { page, context } = await newJourney('composition-route-gate')
  const gallery = `${BASE}/admin/design-system#composition`
  await page.goto(gallery)
  await page.waitForURL(/\/login(?:\?|$)/)
  assert.equal(await page.locator('#composition').count(), 0)
  await login(page, context, 'solo@kit.local')
  await page.goto(gallery)
  await page.waitForURL(/\/app(?:\/|$)/)
  assert.equal(await page.locator('#composition').count(), 0)
  console.log('  PASS: composition keeps the existing anonymous and non-admin route denials')
}

async function invitations() {
  const owner = await newJourney('owner')
  await login(owner.page, owner.context, 'team-owner@kit.local')
  await owner.page.goto(`${BASE}/app/orgs/org_team/members`)
  await owner.page.locator('#invite-email').fill('solo@kit.local')
  const [creation] = await Promise.all([
    owner.page.waitForResponse((response) =>
      browserApiResponse(response, '/api/orgs/org_team/invitations', 'POST'),
    ),
    owner.page.getByRole('button', { name: 'Invite', exact: true }).click(),
  ])
  assert.equal(creation.status(), 201)
  const { invitation } = await creation.json()
  assert.equal(invitation.email, 'solo@kit.local')
  assert.equal(invitation.role, 'member')
  assert.equal(invitation.status, 'pending')
  assert.match(invitation.id, /^inv_/)

  const solo = await newJourney('invitee')
  await login(solo.page, solo.context, 'solo@kit.local')
  await solo.page.goto(`${BASE}/invite/accept?invitationId=${encodeURIComponent(invitation.id)}`)
  const [acceptance] = await Promise.all([
    solo.page.waitForResponse((response) =>
      browserApiResponse(response, `/api/invitations/${invitation.id}/accept`, 'POST'),
    ),
    solo.page.getByRole('button', { name: 'Join organization' }).click(),
  ])
  assert.equal(acceptance.status(), 200)
  const result = await acceptance.json()
  assert.equal(result.org.id, 'org_team')
  assert.equal(result.membership.role, 'member')
  await solo.page.waitForURL(/\/app(?:\/|$)/)
  const switcher = solo.page.getByRole('button', { name: 'Active organization' })
  await switcher.click()
  await solo.page.getByRole('menuitem', { name: /Team Client/ }).click()
  await switcher.getByText('Team Client', { exact: true }).waitFor({ state: 'visible' })
  await switcher.click()
  await solo.page.getByRole('menuitem', { name: /Solo Space/ }).click()
  await switcher.getByText('Solo Space', { exact: true }).waitFor({ state: 'visible' })

  const reader = await newJourney('reader')
  await login(reader.page, reader.context, 'team-reader@kit.local')
  // Exercise the real session-bound endpoint even though the UI hides this action for readers.
  const denied = await reader.context.request.post(`${API}/api/orgs/org_team/invitations`, {
    headers: { Origin: BASE },
    data: { email: 'denied@kit.local', role: 'member' },
  })
  assert.equal(denied.status(), 403)
  const body = await denied.json()
  assert.equal(body.error.code, 'FORBIDDEN')
  assert.equal(typeof body.error.message, 'string')
  assert.equal(typeof body.requestId, 'string')
  console.log('  PASS: invitation, Organization switch and reader RBAC denial')
}

async function tasksAndLogout() {
  const { page, context } = await newJourney('tasks')
  await login(page, context, 'team-owner@kit.local')
  const switcher = page.getByRole('button', { name: 'Active organization' })
  await switcher.click()
  await page.getByRole('menuitem', { name: /Acme Client/ }).click()
  await switcher.getByText('Acme Client', { exact: true }).waitFor({ state: 'visible' })
  await page.goto(`${BASE}/app/tasks`)
  await page.getByRole('button', { name: 'New task' }).click()
  await page.getByLabel('Title', { exact: true }).fill('Synthetic browser task')
  await page.getByLabel('Description', { exact: true }).fill('Created by browser journey')
  const [creation] = await Promise.all([
    page.waitForResponse((response) => browserApiResponse(response, '/api/tasks', 'POST')),
    page.getByRole('button', { name: 'Save', exact: true }).click(),
  ])
  assert.equal(creation.status(), 201)
  const { task } = await creation.json()
  assert.equal(task.title, 'Synthetic browser task')
  await page
    .getByRole('row')
    .filter({ hasText: 'Synthetic browser task' })
    .waitFor({ state: 'visible' })
  // The example UI has no task editor; use its documented session-bound API, then read via UI.
  const updated = await context.request.patch(`${API}/api/tasks/${encodeURIComponent(task.id)}`, {
    headers: { Origin: BASE, 'X-Org-Id': 'org_acme' },
    data: { title: 'Updated synthetic browser task' },
  })
  assert.equal(updated.status(), 200)
  assert.equal((await updated.json()).task.title, 'Updated synthetic browser task')
  await page.reload()
  await page
    .getByRole('row')
    .filter({ hasText: 'Updated synthetic browser task' })
    .waitFor({ state: 'visible' })
  console.log('  PASS: task creation, update and reload')
  await page.getByRole('button', { name: /team-owner@kit\.local/ }).click()
  const [logout] = await Promise.all([
    page.waitForResponse((response) => browserApiResponse(response, '/api/auth/sign-out', 'POST')),
    // Let the login profile finish before navigating away. Unlike Response.finished(),
    // this event observes the page timeout even if only the headers arrive.
    page.waitForEvent(
      'requestfinished',
      (request) =>
        matchesApiRequest(request, API_ORIGINS, '/api/me', 'GET') &&
        new URL(request.frame().url()).pathname === '/login',
    ),
    page.getByRole('menuitem', { name: 'Sign out' }).click(),
  ])
  assert.equal(logout.status(), 200)
  await page.waitForURL(/\/login(?:\?|$)/)
  const protectedUrl = `${BASE}/app/tasks`
  const profileUrl = `${API}/api/me`
  const protectedResponses = new WeakMap<Request, APIResponse>()
  await page.route(profileUrl, async (route) => {
    const request = route.request()
    if (request.method() !== 'GET' || request.frame().url() !== protectedUrl) {
      await route.continue()
      return
    }
    // Keep the real response outside the document, then deliver it unchanged to the browser.
    const upstream = await route.fetch({ maxRedirects: 0 })
    protectedResponses.set(request, upstream)
    await route.fulfill({ response: upstream })
  })
  const [me] = await Promise.all([
    page.waitForResponse((response) => protectedResponses.has(response.request())),
    page.goto(protectedUrl),
  ])
  await page.unroute(profileUrl)
  assert.equal(me.status(), 401)
  const upstream = protectedResponses.get(me.request())
  assert.ok(upstream)
  // Playwright may supply missing CORS headers when fulfilling an intercepted request.
  const webOrigin = new URL(BASE).origin
  if (new URL(API).origin !== webOrigin) {
    assert.equal(upstream.headers()['access-control-allow-origin'], webOrigin)
  }
  const body = await upstream.json()
  assert.equal(body.error.code, 'UNAUTHORIZED')
  assert.equal(typeof body.error.message, 'string')
  assert.equal(typeof body.requestId, 'string')
  await page.waitForURL(/\/login(?:\?|$)/)
  await page.getByRole('button', { name: 'Sign in', exact: true }).waitFor({ state: 'visible' })
  console.log('  PASS: logout, protected 401 and redirect to sign-in')
}

let failed = false
try {
  await designSystem()
  if (COMPOSITION_ONLY) {
    await compositionAccess()
  } else if (FULL) {
    await invitations()
    await tasksAndLogout()
  }
  for (const { assertClean } of contexts) assertClean()
  console.log(
    `E2E passed (${COMPOSITION_ONLY ? 'composition' : FULL ? 'full journeys' : 'design-system smoke'})`,
  )
} catch (error) {
  failed = true
  // Trace collection can stall. Report the failing operation first.
  console.error(error)
  const directory = process.env.E2E_ARTIFACTS_DIR ?? (await mkdtemp(join(tmpdir(), 'kit-e2e-')))
  await mkdir(directory, { recursive: true })
  for (const { context, page, name } of contexts) {
    await page.screenshot({ path: join(directory, `${name}.png`), fullPage: true }).catch(() => {})
    await context.tracing.stop({ path: join(directory, `${name}.zip`) }).catch(() => {})
  }
  console.error(`E2E diagnostics: ${directory}`)
} finally {
  if (!failed) {
    for (const { context } of contexts) await context.tracing.stop()
  }
  await browser.close()
}
if (failed) process.exitCode = 1
