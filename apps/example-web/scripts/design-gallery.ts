import { resolve } from 'node:path'
import { type Plugin, runnerImport } from 'vite'
import type * as Collect from '../../../scripts/kit/gallery/collect.ts'

const moduleId = 'virtual:design-gallery'
const resolvedId = `\0${moduleId}`

/**
 * Reuse the Kit surface gallery in the design catalog. Only Kit Package surfaces are rendered:
 * this App does not load other Apps. The data ships in the catalog's lazy chunk, behind the same
 * route as the rest of the catalog; no public path is added.
 */
export function designGallery(): Plugin {
  let kit: string
  let data: string

  return {
    name: 'design-gallery',
    async configResolved({ root }) {
      kit = resolve(root, '../..')
      const { module } = await runnerImport<typeof Collect>(
        resolve(kit, 'scripts/kit/gallery/collect.ts'),
        { root },
      )
      data = JSON.stringify(JSON.stringify(await module.collectCheckout(kit, { apps: false })))
    },
    resolveId(id) {
      if (id === moduleId) return resolvedId
    },
    load(id) {
      if (id !== resolvedId) return
      const viewer = JSON.stringify(resolve(kit, 'scripts/kit/gallery/viewer.ts'))
      return `import { mountGallery } from ${viewer}
const data = JSON.parse(${data})
export function mountDesignGallery(container) {
  mountGallery(container, data)
}`
    },
  }
}
