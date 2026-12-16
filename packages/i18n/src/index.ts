/**
 * Locale engine only — catalogs stay app-owned (ADR-0001).
 * Apps pass their own message maps; package never ships product/demo copy.
 *
 * Locale policy = `catalogs` keys. One key → no switcher (`hasLocaleSwitcher`).
 */

export { type ChangelogMessages, changelogMessages } from './changelog'
export { type CommandPaletteMessages, commandPaletteMessages } from './command-palette'

export type LocaleCatalogs<L extends string, M> = Record<L, M>

export type I18nEngine<L extends string, M> = {
  defaultLocale: L
  t: (locale: L) => M
  locales: readonly L[]
}

export function isLocale<L extends string>(
  locales: readonly L[],
  value: string | null | undefined,
): value is L {
  return typeof value === 'string' && (locales as readonly string[]).includes(value)
}

export function resolveLocale<L extends string>(
  locales: readonly L[],
  defaultLocale: L,
  value: string | null | undefined,
): L {
  return isLocale(locales, value) ? value : defaultLocale
}

/** An exact stored locale wins; browser tags then match their registered parents in order. */
export function resolveDisplayLocale<L extends string>(
  locales: readonly L[],
  defaultLocale: L,
  explicit: string | null | undefined,
  browserLanguages: readonly string[] = [],
): L {
  if (isLocale(locales, explicit)) return explicit

  for (const language of browserLanguages) {
    let candidate = language.toLowerCase()
    while (candidate) {
      const match = locales.find((locale) => locale.toLowerCase() === candidate)
      if (match !== undefined) return match
      const separator = candidate.lastIndexOf('-')
      if (separator < 0) break
      candidate = candidate.slice(0, separator)
    }
  }
  return defaultLocale
}

/** Compose a flat catalog using only explicitly editable, existing string keys. */
export function composeDisplayMessages<C extends Record<string, string>>(
  base: C,
  editableKeys: readonly (keyof C & string)[],
  overrides: unknown,
): { [K in keyof C]: string } {
  const result: { [K in keyof C]: string } = { ...base }
  if (overrides === null || typeof overrides !== 'object') return result

  for (const key of editableKeys) {
    if (
      Object.hasOwn(base, key) &&
      typeof base[key] === 'string' &&
      Object.hasOwn(overrides, key)
    ) {
      const value = (overrides as Record<string, unknown>)[key]
      if (typeof value === 'string') {
        Object.defineProperty(result, key, {
          value,
          enumerable: true,
          configurable: true,
          writable: true,
        })
      }
    }
  }
  return result
}

/** False when the app registers a single catalog — UI must hide the switcher. */
export function hasLocaleSwitcher<L extends string>(locales: readonly L[]): boolean {
  return locales.length > 1
}

export function createI18n<L extends string, M>(opts: {
  catalogs: LocaleCatalogs<L, M>
  defaultLocale: L
}): I18nEngine<L, M> {
  const locales = Object.keys(opts.catalogs) as L[]
  if (locales.length === 0) {
    throw new Error('createI18n: catalogs must include at least one locale')
  }
  if (!Object.hasOwn(opts.catalogs, opts.defaultLocale)) {
    throw new Error(`createI18n: defaultLocale "${opts.defaultLocale}" is not in catalogs`)
  }
  return {
    defaultLocale: opts.defaultLocale,
    locales,
    t(locale) {
      return opts.catalogs[locale] ?? opts.catalogs[opts.defaultLocale]
    },
  }
}
