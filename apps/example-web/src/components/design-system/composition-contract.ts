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
  Partial<Record<'full' | 'partial', SkinChoice>>
