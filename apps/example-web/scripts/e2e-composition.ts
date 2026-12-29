import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { COLOR_MODES, type ColorMode } from '@kit/ui/visual-identity'
import type { Locator, Page } from 'playwright-core'

const viewports = [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
] as const
const contexts = ['Home', 'Work'] as const
type Context = (typeof contexts)[number]
type Status = 'Draft' | 'Ready'
const palette = {
  light: { Home: 'rgb(255, 243, 223)', Work: 'rgb(228, 239, 253)' },
  dark: { Home: 'rgb(59, 43, 33)', Work: 'rgb(33, 54, 78)' },
}

async function focusReturns(trigger: Locator) {
  await trigger.and(trigger.page().locator(':focus')).waitFor({ state: 'visible' })
}

async function choose(button: Locator) {
  await button.press('Enter')
  await button.and(button.page().locator('[aria-pressed=true]:focus')).waitFor({ state: 'visible' })
}

function dialogFor(page: Page, name: string) {
  return page.getByRole('dialog', { name, exact: true })
}

async function openRecord(section: Locator, action: string, name: string) {
  const trigger = section.getByRole('button', { name: `${action} ${name}`, exact: true })
  await trigger.press('Enter')
  const dialog = dialogFor(section.page(), name)
  await dialog.waitFor({ state: 'visible' })
  return { dialog, trigger }
}

async function assertStatus(row: Locator, status: string) {
  await row.getByRole('cell', { name: status, exact: true }).waitFor({ state: 'visible' })
}

async function statusSelect(dialog: Locator) {
  const control = dialog.getByRole('combobox', { name: 'Status', exact: true })
  await control.press('Enter')
  const popup = dialog.page().locator('[data-slot=select-content]')
  await popup.getByRole('option', { name: 'Ready', exact: true }).waitFor({ state: 'visible' })
  return { control, popup }
}

async function selectStatus(page: Page, dialog: Locator, status: Status) {
  const { control, popup } = await statusSelect(dialog)
  const focused = page.locator(':focus')
  await popup.getByRole('option').and(focused).waitFor({ state: 'visible' })
  await page.keyboard.press(status === 'Draft' ? 'Home' : 'End')
  await popup.getByRole('option', { name: status, exact: true }).and(focused).waitFor()
  await page.keyboard.press('Enter')
  await popup.waitFor({ state: 'hidden' })
  await focusReturns(control)
  assert.equal((await control.locator('[data-slot=select-value]').textContent())?.trim(), status)
}

function background(locator: Locator) {
  return locator.evaluate((element) => getComputedStyle(element).backgroundColor)
}

async function setMode(page: Page, color: ColorMode) {
  await page.emulateMedia({ colorScheme: color, reducedMotion: 'reduce' })
  await page.locator(color === 'dark' ? 'html.dark' : 'html:not(.dark)').waitFor()
}

function button(section: Locator, name: string) {
  return section.getByRole('button', { name, exact: true })
}

async function visualContext(
  section: Locator,
  field: Locator,
  context: Context,
  color: ColorMode,
  noSkin: boolean,
  directory?: string,
) {
  await choose(button(section, context))
  const page = section.page()
  const file = `${page.viewportSize()?.width}-${color}-${context.toLowerCase()}`
  const edit = button(field, 'Edit Field notes')
  const specimen = section.locator('.composition-specimen')
  const [action, frame] = await Promise.all([edit.boundingBox(), specimen.boundingBox()])
  assert.ok(
    action && frame && action.x + action.width <= frame.x + frame.width,
    'row action stays visible without horizontal scrolling',
  )
  if (directory) await section.screenshot({ path: join(directory, `${file}.jpg`), quality: 80 })
  const { dialog, trigger } = await openRecord(section, 'Edit', 'Field notes')
  assert.equal(await section.getByRole('dialog').count(), 0, 'dialog is portalled')
  const dialogBackground = await background(dialog)
  if (!noSkin) assert.equal(dialogBackground, palette[color][context])
  const { control, popup } = await statusSelect(dialog)
  assert.equal(await section.getByRole('listbox').count(), 0, 'select is portalled')
  assert.equal(await background(popup), dialogBackground, 'portalled controls share context tokens')
  if (directory && !noSkin)
    await page.screenshot({ path: join(directory, `${file}-dialog.jpg`), quality: 80 })
  await page.keyboard.press('Escape')
  await popup.waitFor({ state: 'hidden' })
  await focusReturns(control)
  assert.ok(await dialog.isVisible(), 'first Escape closes only the select')
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'hidden' })
  await focusReturns(trigger)
}

async function compareContexts(
  section: Locator,
  field: Locator,
  noSkin: boolean,
  directory?: string,
) {
  const page = section.page()
  const table = section.getByRole('table')
  const sampleCopy = await table.textContent()
  const heading = section.getByRole('heading', { name: 'Ideas in progress' })
  for (const viewport of viewports) {
    await page.setViewportSize(viewport)
    for (const color of COLOR_MODES) {
      await setMode(page, color)
      const sizes: number[] = []
      for (const context of contexts) {
        await visualContext(section, field, context, color, noSkin, directory)
        assert.equal(await table.textContent(), sampleCopy)
        sizes.push(await heading.evaluate((el) => Number.parseFloat(getComputedStyle(el).fontSize)))
      }
      const [home, work] = sizes
      if (!noSkin) assert.ok(home && work && home > work, 'Home and Work have distinct layouts')
    }
  }
}

async function editAndRead(section: Locator, field: Locator, archive: Locator, saved: Status) {
  const page = section.page()
  const next: Status = saved === 'Draft' ? 'Ready' : 'Draft'
  await assertStatus(field, saved)
  const { dialog, trigger } = await openRecord(section, 'Edit', 'Field notes')
  const focusedInside = dialog.locator(':focus')
  await focusedInside.waitFor({ state: 'visible' })
  for (let index = 0; index < 5; index++) {
    await page.keyboard.press('Tab')
    // Base UI wraps through a focus guard before focusing the next control.
    await focusedInside.waitFor({ state: 'visible', timeout: 1_000 })
  }
  await selectStatus(page, dialog, next)
  await button(dialog, 'Cancel').press('Enter')
  await dialog.waitFor({ state: 'hidden' })
  await focusReturns(trigger)
  await assertStatus(field, saved)
  await openRecord(section, 'Edit', 'Field notes')
  await selectStatus(page, dialog, next)
  await button(dialog, 'Save').press('Enter')
  await dialog.waitFor({ state: 'hidden' })
  await focusReturns(trigger)
  await assertStatus(field, next)
  await assertStatus(archive, 'Ready')
  const readOnly = await openRecord(section, 'View', 'Archive index')
  assert.equal(await button(readOnly.dialog, 'Save').count(), 0)
  assert.equal(await readOnly.dialog.getByRole('combobox').count(), 0)
  await page.keyboard.press('Escape')
  await readOnly.dialog.waitFor({ state: 'hidden' })
  await focusReturns(readOnly.trigger)
  return next
}

async function compareFallback(section: Locator, directory?: string) {
  const specimen = section.locator('.composition-specimen')
  const tableHead = section.getByRole('columnheader', { name: 'Status', exact: true })
  const nativePadding = await tableHead.evaluate((el) => getComputedStyle(el).paddingTop)
  const nativeColor = await background(specimen)
  if (directory) await section.screenshot({ path: join(directory, '390-native.jpg'), quality: 80 })
  await choose(button(section, 'Partial skin'))
  assert.equal(await tableHead.evaluate((el) => getComputedStyle(el).paddingTop), nativePadding)
  assert.notEqual(await background(specimen), nativeColor, 'partial skin still applies its context')
  if (directory) await section.screenshot({ path: join(directory, '390-partial.jpg'), quality: 80 })
  await choose(button(section, 'Full skin'))
  assert.notEqual(await tableHead.evaluate((el) => getComputedStyle(el).paddingTop), nativePadding)
}

export async function compositionJourney(page: Page) {
  const noSkin = process.env.VITE_EXAMPLE_WEB_SKIN === 'none'
  const directory = process.env.E2E_COMPOSITION_SCREENSHOTS
  if (directory) await mkdir(directory, { recursive: true })
  const section = page.locator('#composition')
  await section.getByRole('heading', { name: 'Composition', exact: true }).waitFor()
  const row = (id: string, name: string) =>
    section
      .getByRole('row')
      .filter({ has: page.getByRole('cell', { name: id, exact: true }) })
      .filter({ has: page.getByRole('cell', { name, exact: true }) })
  const field = row('REC-01', 'Field notes')
  const archive = row('REC-02', 'Archive index')
  if (noSkin) {
    assert.equal(await button(section, 'Full skin').count(), 0)
    assert.equal(await button(section, 'Partial skin').count(), 0)
  }
  await compareContexts(section, field, noSkin, directory)
  await setMode(page, 'light')
  const [desktop, mobile] = viewports
  await page.setViewportSize(desktop)
  let saved: Status = 'Draft'
  for (const context of contexts) {
    await choose(button(section, context))
    await section.getByRole('link', { name: 'Collection', exact: true }).press('Enter')
    await page.waitForURL(/#composition-collection$/)
    saved = await editAndRead(section, field, archive, saved)
  }
  await page.setViewportSize(mobile)
  for (const name of noSkin ? ['Native'] : ['Full skin', 'Partial skin', 'Native']) {
    await choose(button(section, name))
    if (name === 'Partial skin') {
      await section.getByText('components.select', { exact: false }).waitFor()
      await section.getByText('templates.table', { exact: false }).waitFor()
    }
    if (name === 'Native') await section.getByText(/Native restoration/).waitFor()
    for (const context of contexts) {
      await choose(button(section, context))
      saved = await editAndRead(section, field, archive, saved)
    }
  }
  if (!noSkin) await compareFallback(section, directory)
  console.log(
    `  PASS: compositions, access and keyboard outcomes (${noSkin ? 'native-only build' : 'full / partial / native'})`,
  )
}
