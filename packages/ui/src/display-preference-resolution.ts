import { resolveDisplayLocale } from '@kit/i18n'
import { type ColorMode, parseTheme, resolveColorMode, type Theme } from './display-theme'

export type DisplayPreferencePolicy<L extends string> = {
  locales: readonly L[]
  defaultLocale: NoInfer<L>
  defaultColorMode?: ColorMode
}

export type ExplicitPreferences = { theme?: string | undefined; locale?: string | undefined }
export type DisplayPreferences<L> = { theme: Theme; colorMode: ColorMode; locale: L }

export function resolveDisplayPreferences<L extends string>(
  policy: DisplayPreferencePolicy<L>,
  inputs: {
    explicit?: ExplicitPreferences | undefined
    systemDark?: boolean | undefined
    languages?: readonly string[] | undefined
  } = {},
): DisplayPreferences<L> {
  const theme = parseTheme(inputs.explicit?.theme) ?? 'system'
  return {
    theme,
    colorMode: resolveColorMode(theme, inputs.systemDark, policy.defaultColorMode ?? 'light'),
    locale: resolveDisplayLocale(
      policy.locales,
      policy.defaultLocale,
      inputs.explicit?.locale,
      inputs.languages,
    ),
  }
}
