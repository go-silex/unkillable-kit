/** Specimen button order. `native` is always present; `full` and `partial` are optional. */
export const compositionSkinOrder = ['full', 'partial', 'native'] as const
export type CompositionSkin = (typeof compositionSkinOrder)[number]

type SkinChoice = {
  gaps: string[]
  contexts: Record<
    'home' | 'work',
    {
      scope: string
      bindings: { templates: Record<string, string>; components: Record<string, string> }
    }
  >
}

export type CompositionSkins = Record<'native', SkinChoice> &
  Partial<Record<Exclude<CompositionSkin, 'native'>, SkinChoice>>
