/**
 * Changelog capability: a validated, source-controlled release catalog whose
 * media live in the Product's own R2 bucket. Isomorphic root; the media
 * handler is `@kit/changelog/server`, the view `@kit/changelog/react`.
 */

export {
  CHANGELOG_CATEGORIES,
  type ChangelogCatalog,
  ChangelogCatalogError,
  type ChangelogCategory,
  type ChangelogInput,
  type ChangelogItem,
  type ChangelogMedia,
  type ChangelogRelease,
  type ChangelogText,
  defineChangelog,
  releaseAnchor,
} from './catalog'
export {
  CHANGELOG_MEDIA_MAX_BYTES,
  CHANGELOG_MEDIA_TYPES,
  type ChangelogMediaExtension,
  type ChangelogMediaKind,
  type ChangelogMediaType,
  detectMediaExtension,
  extensionForFileName,
  mediaKeyFor,
  mediaKind,
  type ParsedMediaKey,
  parseMediaKey,
} from './media'
export {
  type ChangelogMediaView,
  type ChangelogReleaseView,
  type ChangelogView,
  type ChangelogViewOptions,
  changelogMediaViewSchema,
  changelogReleaseViewSchema,
  changelogView,
  changelogViewSchema,
} from './view'
