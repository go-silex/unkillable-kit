import type { ResolvedVisualIdentity } from '@kit/ui/visual-identity'
import * as z from 'zod'
import {
  type LocalSkinAdapter,
  resolveLocalSkin,
  type SkinBindingCatalog,
} from '../../../../scripts/kit/skin/local-skin.ts'
import { installedSkinManifest } from '../../../../scripts/kit/skin/skin-state.ts'
import type {
  CompositionSkin,
  CompositionSkins,
} from '../../src/components/design-system/composition-contract'

const binding = { neutral: 'native', skins: ['shaped'] }
const catalog = {
  templates: { page: binding, navigation: binding, table: binding },
  components: { dialog: binding, select: binding },
} satisfies SkinBindingCatalog

const colors = z.record(z.string(), z.string())
const surface = z.object({ light: colors, dark: colors })
const slots = z.object({ templates: colors, components: colors })
const source = z.object({
  release: z.string(),
  surfaces: z.object({ home: surface, work: surface }),
  recipes: z.object({ full: slots, partial: slots }),
})

function adapter(recipe: 'full' | 'partial'): LocalSkinAdapter {
  return (readJson) => {
    const { release, surfaces, recipes } = source.parse(readJson('design.json'))
    const context = (name: keyof typeof surfaces) => ({
      modes: {
        light: { colors: surfaces[name].light },
        dark: { colors: surfaces[name].dark },
      },
    })
    return {
      sourceVersion: release,
      identity: { contexts: { home: context('home'), work: context('work') } },
      bindings: recipes[recipe],
    }
  }
}

export type BuiltComposition = { skins: CompositionSkins; css: string }

export function loadCompositionSkins(
  visualIdentityCss: (identity: ResolvedVisualIdentity) => string,
  manifestPath?: string,
): BuiltComposition {
  const styles: string[] = []
  const installedManifest =
    manifestPath === undefined ? undefined : installedSkinManifest(manifestPath)
  function choice(recipe: CompositionSkin) {
    const installed = recipe !== 'native'
    const localAdapter = adapter(recipe === 'partial' ? 'partial' : 'full')
    function select(context: 'home' | 'work') {
      const { identity, bindings, gaps } = resolveLocalSkin({
        adapter: localAdapter,
        manifestPath: installed ? installedManifest : undefined,
        catalog,
        context,
      })
      const scope = installed ? `specimen-${recipe}-${context}` : ''
      if (scope) {
        styles.push(
          visualIdentityCss(identity)
            .replace(':root {', `.${scope} {`)
            .replace('.dark {', `.dark .${scope} {`),
        )
      }
      return { context: { scope, bindings }, gaps }
    }
    const home = select('home')
    const work = select('work')
    return {
      contexts: { home: home.context, work: work.context },
      // This specimen consumes browser layout bindings, not Skin assets.
      gaps: home.gaps.filter((gap) => !gap.startsWith('assets.')),
    }
  }
  const native = choice('native')
  const skins: CompositionSkins = installedManifest
    ? { native, full: choice('full'), partial: choice('partial') }
    : { native }
  return { skins, css: styles.join('\n') }
}
