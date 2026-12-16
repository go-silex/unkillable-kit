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
