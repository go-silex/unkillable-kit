import { createI18n } from '@kit/i18n'
import { en } from '../messages/en'
import { fr, type Messages } from '../messages/fr'

export const catalogs = { fr, en }
export type Locale = keyof typeof catalogs

export const { t, defaultLocale, locales } = createI18n<Locale, Messages>({
  defaultLocale: 'fr',
  catalogs,
})

/** Native names for settings / shell. Auth chrome uses uppercase codes. */
export const localeLabels: Record<Locale, string> = {
  fr: 'Français',
  en: 'English',
}
