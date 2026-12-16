import { afterEach, expect, it, vi } from 'vitest'
import { identity } from './identity'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
  document.documentElement.classList.remove('dark')
})

it('takes the Example choice rather than system appearance or the shell’s preference', async () => {
  localStorage.setItem(identity.storageKeys.theme, 'light')
  localStorage.setItem('starter-web-shell.theme', 'dark')
  vi.stubGlobal('matchMedia', () => ({ matches: true }))
  document.documentElement.classList.add('dark')

  // Run the entry after preferences are in place, as the browser does on reload.
  vi.resetModules()
  await import('./theme-boot')

  expect(document.documentElement.classList.contains('dark')).toBe(false)
})

it('keeps system dark at first paint when browser storage is blocked', async () => {
  vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
    throw new Error('Storage disabled')
  })
  vi.stubGlobal('matchMedia', () => ({ matches: true }))

  // Storage is denied before this parser-time entry runs.
  vi.resetModules()
  await import('./theme-boot')

  expect(document.documentElement.classList.contains('dark')).toBe(true)
})
