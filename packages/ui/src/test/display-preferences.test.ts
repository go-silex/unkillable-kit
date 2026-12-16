// @vitest-environment node
import {
  createDisplayPreferenceCookies,
  readBrowserDisplayPreferences,
  resolveDisplayPreferences,
  resolveRequestDisplayPreferences,
} from '@kit/ui/display-preferences'
import {
  type DisplayPreferencePolicy,
  resolveRequestDisplayPreferences as resolveWorkerPreferences,
} from '@kit/ui/display-preferences/request'
import { describe, expect, it } from 'vitest'

const locales = ['fr', 'en'] as const
const policy = {
  locales,
  defaultLocale: 'fr',
  defaultColorMode: 'dark',
} as const satisfies DisplayPreferencePolicy<(typeof locales)[number]>
const cookies = createDisplayPreferenceCookies({ namespace: 'sample', locales })
const request = (headers?: Record<string, string>) =>
  new Request('https://sample.example/document', { headers })

describe('standalone display preferences', () => {
  it('resolves first load with no cookie, weighing supported request languages', () => {
    expect(
      resolveWorkerPreferences(
        request({
          'Accept-Language': 'de-DE,en-GB;q=0.9,fr;q=0.5,fr-CA;q=broken',
          'Sec-CH-Prefers-Color-Scheme': '"light"',
        }),
        policy,
      ),
    ).toEqual({ theme: 'system', colorMode: 'light', locale: 'en' })
  })

  it('honors explicit choices only on a renderer that opts into the cookie namespace', () => {
    const navigation = request({
      Cookie: '__Host-sample-theme=light; __Host-sample-locale=en',
      'Accept-Language': 'fr-CA',
      'Sec-CH-Prefers-Color-Scheme': '"dark"',
    })
    expect(resolveWorkerPreferences(navigation, policy, cookies)).toEqual({
      theme: 'light',
      colorMode: 'light',
      locale: 'en',
    })
    expect(resolveRequestDisplayPreferences(navigation, policy)).toEqual({
      theme: 'system',
      colorMode: 'dark',
      locale: 'fr',
    })
  })

  it('follows system after a fixed choice is replaced and ignores a retired locale', () => {
    const navigation = request({
      Cookie: '__Host-sample-theme=system; __Host-sample-locale=de',
      'Accept-Language': 'en-US',
      'Sec-CH-Prefers-Color-Scheme': '"light"',
    })
    expect(resolveRequestDisplayPreferences(navigation, policy, cookies)).toEqual({
      theme: 'system',
      colorMode: 'light',
      locale: 'en',
    })
  })

  it('uses Product defaults for stale data and unsupported browser signals', () => {
    const navigation = request({
      Cookie: '__Host-sample-theme=night; __Host-sample-locale=de',
      'Accept-Language': 'de, *;q=0.5, en;q=0',
    })
    expect(resolveRequestDisplayPreferences(navigation, policy, cookies)).toEqual({
      theme: 'system',
      colorMode: 'dark',
      locale: 'fr',
    })
    expect(readBrowserDisplayPreferences(policy, { theme: 't', locale: 'l' })).toEqual({
      theme: 'system',
      colorMode: 'dark',
      locale: 'fr',
    })
  })

  it('cannot select a second language from a single-language Product', () => {
    const single = { locales: ['fr'], defaultLocale: 'fr' } as const
    expect(
      resolveDisplayPreferences(single, { explicit: { locale: 'en' }, languages: ['en-GB'] }),
    ).toEqual({ theme: 'system', colorMode: 'light', locale: 'fr' })
  })
})
