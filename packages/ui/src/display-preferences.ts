import {
  type DisplayPreferencePolicy,
  type DisplayPreferences,
  resolveDisplayPreferences,
} from './display-preference-resolution'
import type { ColorMode } from './display-theme'
import { getSystemColorScheme, readDisplayStorage } from './display-theme-browser'

export { createDisplayPreferenceCookies } from './display-preference-cookies'
export {
  type DisplayPreferencePolicy,
  resolveDisplayPreferences,
} from './display-preference-resolution'
export { resolveRequestDisplayPreferences } from './display-preferences-request'
export type { ColorMode, Theme } from './display-theme'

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

/** Apply the stored or system color mode to the document root before first paint. */
export function applyBrowserThemeBoot(
  storageKeys?: { theme: string; locale: string },
  root: HTMLElement | null = typeof document === 'undefined' ? null : document.documentElement,
): ColorMode {
  const lang = root?.lang ?? ''
  const { colorMode } = readBrowserDisplayPreferences(
    { locales: [lang], defaultLocale: lang },
    storageKeys,
  )
  root?.classList.toggle('dark', colorMode === 'dark')
  return colorMode
}
