import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react'
import { type ColorMode, parseTheme, resolveColorMode, type Theme } from './display-theme'
import { getSystemColorScheme, readDisplayStorage } from './display-theme-browser'

export type { Theme } from './display-theme'

type ThemeContext = {
  theme: Theme
  setTheme: (theme: Theme) => void
  resolved: ColorMode
}

const Context = createContext<ThemeContext | null>(null)

export function ThemeProvider({
  children,
  storageKey,
  defaultColorMode = 'light',
  onThemeChange,
}: {
  children: ReactNode
  storageKey: string
  defaultColorMode?: ColorMode
  onThemeChange?: (theme: Theme) => void
}) {
  const [theme, setThemeState] = useState<Theme>(
    () => parseTheme(readDisplayStorage(storageKey)) ?? 'system',
  )
  const [resolved, setResolved] = useState<ColorMode>(defaultColorMode)

  useEffect(() => {
    const media = theme === 'system' ? getSystemColorScheme() : undefined
    const apply = () => {
      const mode = resolveColorMode(theme, media?.matches, defaultColorMode)
      if (typeof document !== 'undefined') {
        document.documentElement.classList.toggle('dark', mode === 'dark')
      }
      setResolved(mode)
    }
    apply()
    if (!media || typeof media.addEventListener !== 'function') return
    media.addEventListener('change', apply)
    return () => media.removeEventListener('change', apply)
  }, [defaultColorMode, theme])

  const setTheme = useCallback(
    (value: Theme) => {
      setThemeState(value)
      try {
        window.localStorage.setItem(storageKey, value)
      } catch {
        // Keep the in-memory selection when storage is unavailable.
      }
      onThemeChange?.(value)
    },
    [onThemeChange, storageKey],
  )

  const value = useMemo(() => ({ theme, setTheme, resolved }), [theme, setTheme, resolved])
  return <Context.Provider value={value}>{children}</Context.Provider>
}

export function useTheme() {
  const context = useContext(Context)
  if (!context) throw new Error('useTheme must be used within ThemeProvider')
  return context
}
