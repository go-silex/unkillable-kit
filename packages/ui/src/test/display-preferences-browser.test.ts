import { afterEach, describe, expect, it, vi } from 'vitest'
import { applyBrowserThemeBoot } from '../display-preferences'

const storageKeys = { theme: 'app.theme', locale: 'app.locale' }

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
  document.documentElement.classList.remove('dark')
})

describe('applyBrowserThemeBoot', () => {
  it.each([
    ['dark', false, 'dark', true],
    ['light', true, 'light', false],
    ['system', true, 'dark', true],
    ['unsupported', true, 'dark', true],
    [null, false, 'light', false],
  ] as const)(
    'applies stored %s choice with system dark=%s to documentElement',
    (theme, systemDark, expectedMode, expectedDark) => {
      if (theme !== null) localStorage.setItem(storageKeys.theme, theme)
      localStorage.setItem('other.theme', expectedDark ? 'light' : 'dark')
      vi.stubGlobal('matchMedia', () => ({ matches: systemDark }))
      document.documentElement.classList.toggle('dark', !expectedDark)

      expect(applyBrowserThemeBoot(storageKeys)).toBe(expectedMode)
      expect(document.documentElement.classList.contains('dark')).toBe(expectedDark)
    },
  )

  it('falls back to system dark when storage is blocked', () => {
    vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
      throw new Error('Storage disabled')
    })
    vi.stubGlobal('matchMedia', () => ({ matches: true }))

    expect(applyBrowserThemeBoot(storageKeys)).toBe('dark')
    expect(document.documentElement.classList.contains('dark')).toBe(true)
  })

  it('supports running without storage keys or a document root', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }))
    expect(applyBrowserThemeBoot(undefined, null)).toBe('dark')
    expect(document.documentElement.classList.contains('dark')).toBe(false)
  })
})
