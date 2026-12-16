import assert from 'node:assert/strict'
import { join } from 'node:path'
import type { Page } from 'playwright-core'

/** The Kit surface gallery inside the catalog: real Package renderers, read-only frames. */
export async function surfacesJourney(page: Page) {
  const directory = process.env.E2E_COMPOSITION_SCREENSHOTS
  // The preview frame takes its appearance from its own color-scheme, not an emulated media.
  await page.emulateMedia({ colorScheme: null })
  const section = page.locator('#surfaces')
  await section.getByRole('heading', { name: 'Surfaces', exact: true }).waitFor()
  const field = (name: string) => section.getByLabel(name, { exact: true })
  const frame = section.locator('iframe')
  await frame.waitFor()
  assert.equal(await frame.getAttribute('sandbox'), 'allow-scripts')

  await field('Surface').selectOption('consent')
  await field('Language').selectOption('fr')
  await field('Visual context').selectOption('handout')
  const backgrounds = new Set<string>()
  for (const mode of ['light', 'dark'] as const) {
    await field('Mode').selectOption(mode)
    for (const width of ['390', '1440']) {
      await field('Viewport').selectOption(width)
      assert.equal(await frame.getAttribute('width'), width)
      const preview = section.frameLocator('iframe')
      await preview.getByRole('heading', { name: 'Autoriser le client MCP' }).waitFor()
      const background = await preview
        .locator('html')
        .evaluate((root) => getComputedStyle(root).backgroundColor)
      backgrounds.add(`${mode}:${background}`)
      if (directory) {
        await page.setViewportSize({ width: Number(width) + 360, height: 1100 })
        await section.screenshot({ path: join(directory, `surfaces-consent-${mode}-${width}.png`) })
      }
    }
  }

  // Each mode keeps one background at both widths, and the two modes differ.
  assert.equal(backgrounds.size, 2, [...backgrounds].join(', '))
  assert.notEqual(...([...backgrounds].map((entry) => entry.split(':')[1]) as [string, string]))

  // Preview links stay inert: clicking or pressing Enter leaves the frame on the same document.
  await field('Surface').selectOption('email-magic-link')
  const email = section.frameLocator('iframe')
  const links = email.locator('a[href]')
  const count = await links.count()
  assert.ok(count > 0)
  assert.equal(await email.locator('a[href]:not([href="about:srcdoc#"])').count(), 0)
  const link = links.first()
  await link.click()
  await link.press('Enter')
  // A navigation would replace the frame's document within this delay.
  await page.waitForTimeout(500)
  assert.equal(await links.count(), count)

  await field('Format').selectOption('text')
  const text = await section.locator('pre').textContent()
  assert.match(text ?? '', /^Subject: /)
  assert.match(text ?? '', /https:\/\/app\.example\.test\/sign-in\?token=synthetic/)
  console.log('  PASS: catalog reuses the read-only surface gallery')
}
