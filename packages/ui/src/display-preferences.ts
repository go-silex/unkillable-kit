import { resolveDisplayLocale } from '@kit/i18n'
import {
  type ColorMode,
  getSystemColorScheme,
  parseTheme,
  readDisplayStorage,
  resolveColorMode,
  type Theme,
} from './display-theme'

export { createDisplayPreferenceCookies } from './display-preference-cookies'
export type { ColorMode, Theme } from './display-theme'

export type DisplayPreferencePolicy<L extends string> = {
  locales: readonly L[]
  defaultLocale: NoInfer<L>
  defaultColorMode?: ColorMode
}

type ExplicitPreferences = { theme?: string | undefined; locale?: string | undefined }
type DisplayPreferences<L> = { theme: Theme; colorMode: ColorMode; locale: L }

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

/** Resolve in a standalone browser document using the App's same-origin storage keys. */
export function readBrowserDisplayPreferences<L extends string>(
  policy: DisplayPreferencePolicy<L>,
  storageKeys?: { theme: string; locale: string },
): DisplayPreferences<L> {
  const navigator = typeof window === 'undefined' ? undefined : window.navigator
  const theme = storageKeys && readDisplayStorage(storageKeys.theme)
  return resolveDisplayPreferences(policy, {
    explicit: storageKeys && { theme, locale: readDisplayStorage(storageKeys.locale) },
    systemDark: theme === 'light' || theme === 'dark' ? undefined : getSystemColorScheme()?.matches,
    languages: navigator?.languages?.length
      ? navigator.languages
      : navigator?.language
        ? [navigator.language]
        : undefined,
  })
}

function preferredLanguages(header: string | null): string[] | undefined {
  if (!header) return undefined
  const preferences: { language: string; weight: number }[] = []
  for (const range of header.split(',')) {
    const match =
      /^([a-z]{1,8}(?:-[a-z0-9]{1,8})*)(?:\s*;\s*q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?$/i.exec(
        range.trim(),
      )
    if (!match) continue
    const weight = match[2] === undefined ? 1 : Number(match[2])
    if (weight > 0) preferences.push({ language: match[1]!, weight })
  }
  return preferences.sort((a, b) => b.weight - a.weight).map(({ language }) => language)
}

/** Resolve an HTTP document without looking up a session or installing request middleware. */
export function resolveRequestDisplayPreferences<L extends string>(
  request: Request,
  policy: DisplayPreferencePolicy<L>,
  cookies?: { read: (header: string | null) => ExplicitPreferences },
): DisplayPreferences<L> {
  const explicit = cookies?.read(request.headers.get('Cookie'))
  const hint = request.headers.get('Sec-CH-Prefers-Color-Scheme')
  return resolveDisplayPreferences(policy, {
    explicit,
    systemDark: hint === '"dark"' ? true : hint === '"light"' ? false : undefined,
    languages: preferredLanguages(request.headers.get('Accept-Language')),
  })
}
