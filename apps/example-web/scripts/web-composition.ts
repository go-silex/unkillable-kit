import { resolve } from 'node:path'
import { type Plugin, runnerImport } from 'vite'
import type * as VisualIdentity from '../../../packages/ui/src/visual-identity/index.ts'
import { type BuiltComposition, loadCompositionSkins } from './composition-skin/data.ts'

const moduleId = 'virtual:composition-skins'
const resolvedId = `\0${moduleId}`

export function webComposition(): Plugin {
  let stylesheet: string
  let composition: BuiltComposition

  return {
    name: 'web-composition',
    enforce: 'pre',
    async configResolved({ root }) {
      const { module } = await runnerImport<typeof VisualIdentity>(
        resolve(root, '../../packages/ui/src/visual-identity/index.ts'),
        { root },
      )
      stylesheet = resolve(root, 'src/components/design-system/composition.css')
      composition = loadCompositionSkins(
        module.visualIdentityCss,
        // A public build selector; the Vite task forwards it and hashes it in Turbo.
        process.env.VITE_EXAMPLE_WEB_SKIN === 'none'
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
