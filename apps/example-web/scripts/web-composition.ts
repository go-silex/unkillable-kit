import { resolve } from 'node:path'
import { type Plugin, runnerImport } from 'vite'
import type * as Composition from './composition-skin/data'

const moduleId = 'virtual:composition-skins'
const resolvedId = `\0${moduleId}`

export function webComposition(): Plugin {
  let stylesheet: string
  let composition: Composition.BuiltComposition

  return {
    name: 'web-composition',
    enforce: 'pre',
    async configResolved({ root }) {
      const { module } = await runnerImport<typeof Composition>(
        resolve(root, 'scripts/composition-skin/data.ts'),
        { root },
      )
      stylesheet = resolve(root, 'src/components/design-system/composition.css')
      composition = module.loadCompositionSkins(
        process.env.EXAMPLE_WEB_SKIN === 'none'
          ? undefined
          : resolve(root, 'scripts/composition-skin/manifest.json'),
      )
    },
    resolveId(id) {
      if (id === moduleId) return resolvedId
    },
    load(id) {
      if (id === resolvedId)
        return `export const compositionSkins = ${JSON.stringify(composition.skins)}`
    },
    transform(source, id) {
      if (id === stylesheet && composition.css) return `${composition.css}\n${source}`
    },
  }
}
