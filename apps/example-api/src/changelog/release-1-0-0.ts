import type { ChangelogRelease } from '@kit/changelog'

export const release100: ChangelogRelease<'fr' | 'en'> = {
  id: 'release-notes',
  version: '1.0.0',
  date: '2026-10-01',
  title: { fr: 'Les nouveautés dans le Kit', en: 'What’s new in the Kit' },
  items: [
    {
      category: 'new',
      text: {
        fr: 'Consultez les notes de version depuis le menu utilisateur.',
        en: 'Open release notes from the user menu.',
      },
    },
  ],
}
