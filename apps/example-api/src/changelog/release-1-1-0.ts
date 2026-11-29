import type { ChangelogRelease } from '@kit/changelog'

export const release110: ChangelogRelease<'fr' | 'en'> = {
  id: 'release-navigation',
  version: '1.1.0',
  date: '2026-11-01',
  title: { fr: 'Retrouvez une version plus vite', en: 'Find a release faster' },
  summary: {
    fr: 'Chaque version dispose maintenant de son propre lien.',
    en: 'Each release now has its own link.',
  },
  items: [
    {
      category: 'improved',
      text: {
        fr: 'Passez directement à une version depuis le sommaire.',
        en: 'Jump straight to a release from the version list.',
      },
    },
    {
      category: 'fixed',
      text: {
        fr: 'La version la plus récente reste en haut de la page.',
        en: 'The newest release stays at the top of the page.',
      },
    },
  ],
}
