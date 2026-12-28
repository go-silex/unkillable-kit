import { describe, expect, it } from 'vitest'
import { defaultLocale, locales, t } from './i18n'

describe('i18n', () => {
  it('defaults to FR and loads the FR and EN catalogs', () => {
    expect(defaultLocale).toBe('fr')
    expect(locales).toEqual(['fr', 'en'])
    expect(t('fr').login).toBe('Connexion')
    expect(t('en').login).toBe('Sign in')
  })
})
