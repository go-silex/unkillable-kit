import { parseTheme, type Theme } from './display-theme'

const MAX_AGE = 60 * 60 * 24 * 365
const NAMESPACE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const LOCALE = /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/

const COOKIE_PADDING = /^[ \t]$/

function uniqueCookie(parts: readonly string[], name: string): string | undefined {
  let found = false
  let value: string | undefined
  for (const part of parts) {
    // Skip only HTTP separator whitespace; compare the exact wire name.
    let start = 0
    while (COOKIE_PADDING.test(part.charAt(start))) start++
    if (!part.startsWith(name, start)) continue

    const separator = start + name.length
    let end = part.length
    while (end > separator && COOKIE_PADDING.test(part.charAt(end - 1))) end--
    const hasValue = part[separator] === '='
    if (!hasValue && end !== separator) continue

    if (found) return undefined
    found = true
    if (hasValue) value = part.slice(separator + 1, end)
  }
  return value
}

/** Optional, host-only persistence for display preferences. */
export function createDisplayPreferenceCookies<L extends string>({
  namespace,
  locales,
}: {
  namespace: string
  locales: readonly L[]
}) {
  if (typeof namespace !== 'string' || namespace.length > 64 || !NAMESPACE.test(namespace)) {
    throw new TypeError('Invalid display preference cookie namespace')
  }

  const supportedLocales = new Set<L>()
  for (const locale of locales) {
    if (typeof locale !== 'string' || locale.length > 64 || !LOCALE.test(locale)) {
      throw new TypeError('Invalid display preference locale')
    }
    try {
      Intl.getCanonicalLocales(locale)
    } catch {
      throw new TypeError('Invalid display preference locale')
    }
    supportedLocales.add(locale)
  }

  const themeName = `__Host-${namespace}-theme`
  const localeName = `__Host-${namespace}-locale`

  function write(name: string, value: string) {
    try {
      if (
        typeof window === 'undefined' ||
        window.location.protocol !== 'https:' ||
        typeof document === 'undefined'
      )
        return
      // biome-ignore lint/suspicious/noDocumentCookie: persist validated values before the next navigation — DEBT:sync-display-cookie
      document.cookie = `${name}=${value}; Max-Age=${MAX_AGE}; Path=/; Secure; SameSite=Lax`
    } catch {
      // Cookies can be unavailable even in a browser.
    }
  }

  return {
    setTheme(value: Theme): void {
      if (parseTheme(value) !== undefined) write(themeName, value)
    },
    setLocale(value: L): void {
      if (supportedLocales.has(value)) write(localeName, value)
    },
    read(cookieHeader: string | null | undefined): { theme?: Theme; locale?: L } {
      const result: { theme?: Theme; locale?: L } = {}
      if (!cookieHeader) return result

      const parts = cookieHeader.split(';')
      const theme = parseTheme(uniqueCookie(parts, themeName))
      if (theme !== undefined) result.theme = theme
      const locale = uniqueCookie(parts, localeName) as L | undefined
      if (locale !== undefined && supportedLocales.has(locale)) result.locale = locale
      return result
    },
  }
}
