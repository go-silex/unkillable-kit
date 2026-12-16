import { createReactI18n } from '@kit/i18n/react'
import { identity } from '../identity/identity'
import { catalogs, defaultLocale } from './i18n'

export const { LocaleProvider, useLocale } = createReactI18n({
  catalogs,
  defaultLocale,
  storageKey: identity.storageKeys.locale,
})
