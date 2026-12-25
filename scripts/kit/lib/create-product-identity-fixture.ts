import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { readUtf8 } from './create-product-process'

const skin = resolve(import.meta.dir, '../skin')

export const suppliedDesign = `---
version: alpha
name: Northstar
colors:
  primary: '#0b3d5c'
  primary-foreground: '#ffffff'
---

# Northstar
`

/** The synthetic adapter, written for the directory where a Product keeps it. */
export const suppliedAdapter = readUtf8(join(skin, 'synthetic-adapter.ts'))
  .replaceAll("'./local-skin.ts'", "'../../../scripts/kit/skin/local-skin'")
  .replaceAll('syntheticAdapter', 'adapter')
const suppliedCatalog = `
export const catalog = {
  components: { button: { neutral: 'neutral-button', skins: ['outline-button'] } },
  templates: { panel: { neutral: 'neutral-panel', skins: ['framed-panel'] } },
}
`

/** Write what an operator would supply, outside any checkout. */
export function supplyIdentity(directory: string) {
  mkdirSync(directory, { recursive: true })
  const design = join(directory, 'DESIGN.md')
  const adapter = join(directory, 'adapter.ts')
  writeFileSync(design, suppliedDesign)
  writeFileSync(adapter, suppliedAdapter + suppliedCatalog)
  return { design, adapter, skin: join(skin, 'fixture/materialized') }
}
