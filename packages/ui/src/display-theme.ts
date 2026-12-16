export type ColorMode = 'light' | 'dark'
export type Theme = ColorMode | 'system'

export function parseTheme(value: string | null | undefined): Theme | undefined {
  return value === 'light' || value === 'dark' || value === 'system' ? value : undefined
}

export function resolveColorMode(
  theme: Theme,
  systemDark: boolean | undefined,
  defaultColorMode: ColorMode,
): ColorMode {
  if (theme !== 'system') return theme
  return systemDark === undefined ? defaultColorMode : systemDark ? 'dark' : 'light'
}

export function readDisplayStorage(key: string): string | undefined {
  if (typeof window === 'undefined') return undefined
  try {
    return window.localStorage.getItem(key) ?? undefined
  } catch {
    return undefined
  }
}

export function getSystemColorScheme(): MediaQueryList | undefined {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined
  try {
    return window.matchMedia('(prefers-color-scheme: dark)')
  } catch {
    return undefined
  }
}
