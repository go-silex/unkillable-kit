import assert from 'node:assert/strict'
import type { Page } from 'playwright-core'

export async function galleryOverlays(page: Page) {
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
