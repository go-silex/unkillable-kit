import { expect, it, vi } from 'vitest'
import { identity } from './identity'

it.each([
  ['dark', false, true],
  ['light', true, false],
] as const)(
  'boots the stored %s choice with system dark=%s before React mounts',
  async (theme, systemDark, dark) => {
    localStorage.setItem(identity.storageKeys.theme, theme)
    localStorage.setItem('kit.theme', dark ? 'light' : 'dark')
    vi.stubGlobal('matchMedia', () => ({ matches: systemDark }))
    document.documentElement.classList.toggle('dark', !dark)
    // Each case sets storage before the parser-time entry executes.
    vi.resetModules()
    await import('./theme-boot')
    expect(document.documentElement.classList.contains('dark')).toBe(dark)
  },
)
