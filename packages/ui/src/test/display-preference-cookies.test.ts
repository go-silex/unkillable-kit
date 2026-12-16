import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDisplayPreferenceCookies } from '../display-preference-cookies'

const createCookies = () =>
  createDisplayPreferenceCookies({ namespace: 'example-app', locales: ['en', 'fr-FR'] as const })

afterEach(() => vi.unstubAllGlobals())

describe('display preference cookies', () => {
  it('writes only explicit values with host-only HTTPS cookie attributes', () => {
    const write = vi.fn()
    vi.stubGlobal('window', { location: { protocol: 'https:' } })
    vi.stubGlobal('document', {
      set cookie(value: string) {
        write(value)
      },
    })
    const cookies = createCookies()
    expect(cookies.read('__Host-example-app-theme=dark')).toEqual({ theme: 'dark' })
    expect(write).not.toHaveBeenCalled()

    cookies.setTheme('system')
    cookies.setLocale('fr-FR')
    expect(write.mock.calls).toEqual([
      ['__Host-example-app-theme=system; Max-Age=31536000; Path=/; Secure; SameSite=Lax'],
      ['__Host-example-app-locale=fr-FR; Max-Age=31536000; Path=/; Secure; SameSite=Lax'],
    ])
    expect(
      cookies.read('__Host-example-app-theme=system; __Host-example-app-locale=fr-FR'),
    ).toEqual({ theme: 'system', locale: 'fr-FR' })
  })

  it('does not write on HTTP, without browser globals, or for invalid runtime values', () => {
    const write = vi.fn()
    vi.stubGlobal('document', {
      set cookie(value: string) {
        write(value)
      },
    })
    vi.stubGlobal('window', { location: { protocol: 'http:' } })
    const cookies = createCookies()
    cookies.setTheme('dark')
    cookies.setLocale('en')
    vi.stubGlobal('window', { location: { protocol: 'https:' } })
    cookies.setTheme('dark; Domain=example.com' as never)
    cookies.setLocale('en; Secure' as never)
    vi.stubGlobal('window', undefined)
    cookies.setTheme('dark')
    expect(write).not.toHaveBeenCalled()
  })

  it('ignores unavailable cookie writes', () => {
    vi.stubGlobal('window', { location: { protocol: 'https:' } })
    vi.stubGlobal('document', {
      set cookie(_value: string) {
        throw new Error('blocked')
      },
    })
    expect(() => createCookies().setTheme('light')).not.toThrow()
  })

  it('ignores invalid and unsupported values independently', () => {
    const cookies = createCookies()
    expect(cookies.read(null)).toEqual({})
    expect(cookies.read(undefined)).toEqual({})
    expect(cookies.read('__Host-example-app-theme=old; __Host-example-app-locale=en')).toEqual({
      locale: 'en',
    })
    expect(cookies.read('__Host-example-app-theme=light; __Host-example-app-locale=de')).toEqual({
      theme: 'light',
    })
    expect(
      cookies.read('__Host-example-app-theme=%64ark; __Host-example-app-locale=en_US'),
    ).toEqual({})
    expect(cookies.read('__Host-other-theme=dark; __Host-example-app-theme=dark=extra')).toEqual({})
  })

  it('excludes each duplicated name even when one occurrence is malformed', () => {
    const cookies = createCookies()
    expect(
      cookies.read(
        '__Host-example-app-theme=dark; __Host-example-app-theme=light; __Host-example-app-locale=en',
      ),
    ).toEqual({ locale: 'en' })
    expect(
      cookies.read(
        '__Host-example-app-theme=dark; __Host-example-app-locale; __Host-example-app-locale=en',
      ),
    ).toEqual({ theme: 'dark' })
    expect(cookies.read('__Host-example-app-theme=dark; __Host-example-app-theme=dark')).toEqual({})
  })

  it('keeps exact cookie names distinct despite whitespace-like characters', () => {
    const cookies = createCookies()
    expect(cookies.read('\u00a0__Host-example-app-theme=dark')).toEqual({})
    expect(
      cookies.read(
        '__Host-example-app-theme=light; \u00a0__Host-example-app-theme=dark; \t__Host-example-app-locale=en',
      ),
    ).toEqual({ theme: 'light', locale: 'en' })
  })

  it('rejects unsafe configuration and snapshots the supported locales', () => {
    for (const namespace of ['', 'bad;name', 'bad name', 'A', '-app', 'a'.repeat(65)]) {
      expect(() => createDisplayPreferenceCookies({ namespace, locales: ['en'] })).toThrow()
    }
    for (const locale of [
      '',
      'en_US',
      'en;Secure',
      'not-a-valid-locale-tag-too-long-123456789',
      'a'.repeat(65),
    ]) {
      expect(() =>
        createDisplayPreferenceCookies({ namespace: 'app', locales: [locale] }),
      ).toThrow()
    }
    const locales = ['en']
    const cookies = createDisplayPreferenceCookies({ namespace: 'app', locales })
    locales.push('fr')
    expect(cookies.read('__Host-app-locale=fr')).toEqual({})
  })
})
