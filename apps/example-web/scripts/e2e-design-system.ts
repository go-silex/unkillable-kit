/** Real browser smoke; E2E_FULL=1 also exercises seeded tenancy and task journeys. */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type BrowserContext, chromium, type Page, type Response } from 'playwright-core'

const BASE = process.env.E2E_BASE_URL ?? 'http://127.0.0.1:5173'
const API = process.env.E2E_API_URL ?? 'http://127.0.0.1:8787'
const FULL = process.env.E2E_FULL === '1'
const DEMO_EMAIL = (!FULL && process.env.E2E_DEMO_EMAIL) || 'demo@kit.local'
const PASSWORD = (!FULL && process.env.E2E_DEMO_PASSWORD) || 'demo-password-change-me'
const errors: string[] = []
const expectedResourceFailures = new Set<string>()
const contexts: { context: BrowserContext; page: Page; name: string }[] = []

function browserApiResponse(response: Response, path: string, method: string) {
  const { origin, pathname } = new URL(response.url())
  return (
    (origin === API || (!FULL && origin === BASE)) &&
    pathname === path &&
    response.request().method() === method
  )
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
  await context.addInitScript(() => localStorage.setItem('kit.locale', 'en'))
  const page = await context.newPage()
  contexts.push({ context, page, name })
  page.setDefaultTimeout(15_000)
  page.on('pageerror', (error) => errors.push(`${name}: pageerror: ${error}`))
  page.on('response', (response) => {
    // The login screen probes the unauthenticated profile. Nothing else is ignored.
    const url = new URL(response.url())
    if (
      response.status() === 401 &&
      (url.origin === API || url.origin === BASE) &&
      url.pathname === '/api/me'
    ) {
      expectedResourceFailures.add(`${name}:${response.url()}:401`)
    }
  })
  page.on('console', (message) => {
    if (message.type() !== 'error') return
    const location = message.location().url
    const text = message.text()
    if (
      text ===
        'Failed to load resource: the server responded with a status of 401 (Unauthorized)' &&
      (location === `${API}/api/me` || location === `${BASE}/api/me`)
    ) {
      // Record now and check the matching actual response after the journey.
      errors.push(`resource:${name}:${location}:401`)
    } else {
      errors.push(`${name}: console: ${text} (${location})`)
    }
  })
  return { context, page }
}

async function login(page: Page, context: BrowserContext, email: string) {
  await page.goto(`${BASE}/login`)
  await page.getByLabel('Email', { exact: true }).fill(email)
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD)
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
    cookies.some((cookie) => /session_token/.test(cookie.name) && cookie.httpOnly && cookie.value),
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
  const { page, context } = await newJourney('design-system')
  await login(page, context, DEMO_EMAIL)
  console.log('  PASS: form login and HttpOnly session across reload')
  await page.goto(`${BASE}/admin/design-system#overlays`)
  const tabsSection = page.locator('#tabs')
  const tabs = tabsSection.getByRole('tablist')
  const first = tabs.getByRole('tab').first()
  const second = tabs.getByRole('tab').nth(1)
  await first.focus()
  await first.press('ArrowRight')
  await second.and(page.locator(':focus[aria-selected="true"]')).waitFor({ state: 'visible' })
  const label = (await second.textContent())?.trim()
  assert.ok(label, 'the second tab labels its panel')
  await tabsSection
    .getByRole('tabpanel', { name: label, exact: true })
    .waitFor({ state: 'visible' })

  const dropdown = page.getByRole('button', { name: 'Dropdown', exact: true })
  const menu = page.locator('[data-slot="dropdown-menu-label"]').filter({ hasText: 'Actions' })
  await dropdown.click()
  await menu.waitFor({ state: 'visible' })
  await page.keyboard.press('Escape')
  await menu.waitFor({ state: 'hidden' })
  for (const [button, slot, title] of [
    ['Open Dialog', 'dialog-title', 'Dialog reference'],
    ['Open Sheet', 'sheet-title', 'Sheet reference'],
  ]) {
    await page.getByRole('button', { name: button, exact: true }).click()
    const heading = page.locator(`[data-slot="${slot}"]`).filter({ hasText: title })
    await heading.waitFor({ state: 'visible' })
    await page.keyboard.press('Escape')
    await heading.waitFor({ state: 'hidden' })
  }
  console.log('  PASS: keyboard tabs and dropdown, dialog and sheet')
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
    page.getByRole('menuitem', { name: 'Sign out' }).click(),
  ])
  assert.equal(logout.status(), 200)
  await page.waitForURL(/\/login(?:\?|$)/)
  const [me] = await Promise.all([
    page.waitForResponse((response) => browserApiResponse(response, '/api/me', 'GET')),
    page.goto(`${BASE}/app/tasks`),
  ])
  assert.equal(me.status(), 401)
  const body = await me.json()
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
  if (FULL) {
    await invitations()
    await tasksAndLogout()
  }
  const unexpected = errors.filter(
    (error) =>
      !(
        error.startsWith('resource:') &&
        expectedResourceFailures.has(error.slice('resource:'.length))
      ),
  )
  assert.deepEqual(unexpected, [], 'unexpected browser errors')
  console.log(`E2E passed (${FULL ? 'full journeys' : 'design-system smoke'})`)
} catch (error) {
  failed = true
  const directory = process.env.E2E_ARTIFACTS_DIR ?? (await mkdtemp(join(tmpdir(), 'kit-e2e-')))
  await mkdir(directory, { recursive: true })
  for (const { context, page, name } of contexts) {
    await page.screenshot({ path: join(directory, `${name}.png`), fullPage: true }).catch(() => {})
    await context.tracing.stop({ path: join(directory, `${name}.zip`) }).catch(() => {})
  }
  console.error(`E2E diagnostics: ${directory}`)
  console.error(error)
} finally {
  if (!failed) {
    for (const { context } of contexts) await context.tracing.stop()
  }
  await browser.close()
}
if (failed) process.exitCode = 1
