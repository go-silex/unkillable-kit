import { changelogMessages } from '@kit/i18n'

export const changelogFr = {
  changelogTitle: 'Nouveautés',
  changelogDesc: 'Découvrez les dernières améliorations et corrections du kit.',
  changelogEmpty: 'Aucune note de version pour le moment.',
  changelogVersions: 'Versions',
  changelogLatest: 'Dernière version',
  changelogNew: 'Nouveau',
  changelogImproved: 'Amélioration',
  changelogFixed: 'Correction',
  changelogMediaUnavailable: 'Média indisponible',
}

export type ChangelogCatalogMessages = typeof changelogFr

export const changelogEn: ChangelogCatalogMessages = {
  changelogTitle: "What's new",
  changelogDesc: 'Discover the latest Kit improvements and fixes.',
  changelogEmpty: changelogMessages.empty,
  changelogVersions: changelogMessages.versions,
  changelogLatest: changelogMessages.latest,
  changelogNew: changelogMessages.categories.new,
  changelogImproved: changelogMessages.categories.improved,
  changelogFixed: changelogMessages.categories.fixed,
  changelogMediaUnavailable: changelogMessages.mediaUnavailable,
}
