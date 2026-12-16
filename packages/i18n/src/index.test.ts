import { describe, expect, it } from 'vitest'
import {
  composeDisplayMessages,
  createI18n,
  hasLocaleSwitcher,
  isLocale,
  resolveDisplayLocale,
  resolveLocale,
} from './index'

describe('createI18n', () => {
  it('resolves catalogs without embedding product strings in package', () => {
    type L = 'fr' | 'en'
    const i18n = createI18n<L, { hello: string }>({
      defaultLocale: 'fr',
      catalogs: {
        fr: { hello: 'bonjour' },
        en: { hello: 'hello' },
      },
    })
    expect(i18n.t('fr').hello).toBe('bonjour')
    expect(i18n.t('en').hello).toBe('hello')
    expect(i18n.locales).toEqual(['fr', 'en'])
    // unknown locale falls back to default
    expect(i18n.t('de' as L).hello).toBe('bonjour')
  })

  it('accepts a single catalog (product mono-locale)', () => {
    const i18n = createI18n<'fr', { hello: string }>({
      defaultLocale: 'fr',
      catalogs: { fr: { hello: 'bonjour' } },
    })
    expect(i18n.locales).toEqual(['fr'])
    expect(hasLocaleSwitcher(i18n.locales)).toBe(false)
    expect(i18n.t('fr').hello).toBe('bonjour')
  })

  it('rejects empty catalogs and a defaultLocale missing from catalogs', () => {
    expect(() =>
      createI18n({ defaultLocale: 'fr', catalogs: {} as Record<'fr', { hello: string }> }),
    ).toThrow(/at least one locale/)
    expect(() =>
      createI18n({
        defaultLocale: 'en' as 'fr',
        catalogs: { fr: { hello: 'bonjour' } },
      }),
    ).toThrow(/defaultLocale "en"/)
  })
})

describe('locale policy helpers', () => {
  const locales = ['fr', 'en'] as const

  it('isLocale / resolveLocale ignore stale stored values', () => {
    expect(isLocale(locales, 'en')).toBe(true)
    expect(isLocale(locales, 'de')).toBe(false)
    expect(isLocale(locales, null)).toBe(false)
    expect(resolveLocale(locales, 'fr', 'en')).toBe('en')
    expect(resolveLocale(locales, 'fr', 'de')).toBe('fr')
    expect(resolveLocale(['fr'] as const, 'fr', 'en')).toBe('fr')
  })

  it('resolves exact stored locales before ordered browser tags and their parents', () => {
    const supported = ['fr', 'en', 'zh-Hant', 'pt-BR'] as const
    expect(resolveDisplayLocale(supported, 'fr', 'en', ['fr-CA'])).toBe('en')
    expect(resolveDisplayLocale(supported, 'fr', 'EN', ['ZH-hant-TW', 'en-US'])).toBe('zh-Hant')
    expect(resolveDisplayLocale(supported, 'fr', 'stale', ['de-DE', 'en-GB'])).toBe('en')
    expect(resolveDisplayLocale(supported, 'fr', null, ['pt-PT'])).toBe('fr')
    expect(resolveDisplayLocale(supported, 'fr', undefined, [])).toBe('fr')
  })

  it('composes only allowlisted existing string values without changing the base', () => {
    const base = { heading: 'Heading', action: 'Action', protected: 'Protected' }
    const overrides = { heading: '', action: 42, protected: 'Changed', extra: 'Extra' }
    expect(
      composeDisplayMessages(base, ['heading', 'action', 'extra'] as never, overrides),
    ).toEqual({
      heading: '',
      action: 'Action',
      protected: 'Protected',
    })
    expect(base.heading).toBe('Heading')
    expect(
      composeDisplayMessages(base, ['heading'], Object.create({ heading: 'Inherited' })),
    ).toEqual(base)
    expect(composeDisplayMessages(base, ['heading'], null)).toEqual(base)
  })

  it('hasLocaleSwitcher is true only when more than one catalog is registered', () => {
    expect(hasLocaleSwitcher(locales)).toBe(true)
    expect(hasLocaleSwitcher(['fr'] as const)).toBe(false)
    expect(hasLocaleSwitcher([] as const)).toBe(false)
  })
})
