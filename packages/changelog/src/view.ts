import * as z from 'zod'
import {
  CHANGELOG_CATEGORIES,
  type ChangelogCatalog,
  type ChangelogText,
  releaseAnchor,
  resolveChangelogText,
} from './catalog'
import { CHANGELOG_MEDIA_KINDS, CHANGELOG_MEDIA_TYPES, parseMediaKey } from './media'

const mediaTypes = Object.values(CHANGELOG_MEDIA_TYPES)

/** Media of one release in the response DTO; URLs come from the Product's `mediaUrl`. */
export const changelogMediaViewSchema = z.object({
  kind: z.enum(CHANGELOG_MEDIA_KINDS),
  type: z.enum(mediaTypes),
  url: z.string(),
  alt: z.string(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  posterUrl: z.string().optional(),
})

export const changelogReleaseViewSchema = z
  .object({
    id: z.string(),
    anchor: z.string(),
    version: z.string(),
    date: z.string(),
    latest: z.boolean(),
    title: z.string(),
    summary: z.string().optional(),
    items: z.array(
      z.object({ text: z.string(), category: z.enum(CHANGELOG_CATEGORIES).optional() }),
    ),
    media: z.array(changelogMediaViewSchema),
  })
  .superRefine(({ items }, ctx) => {
    const seen = new Set<string>()
    for (const [index, { text }] of items.entries()) {
      if (seen.has(text)) {
        ctx.addIssue({
          code: 'custom',
          path: ['items', index, 'text'],
          message: 'Duplicate item text',
        })
      }
      seen.add(text)
    }
  })

/** Response DTO of a changelog list route, localized for one locale. */
export const changelogViewSchema = z.object({
  locale: z.string(),
  releases: z.array(changelogReleaseViewSchema),
})

export type ChangelogMediaView = z.infer<typeof changelogMediaViewSchema>
export type ChangelogReleaseView = z.infer<typeof changelogReleaseViewSchema>
export type ChangelogView = z.infer<typeof changelogViewSchema>

export type ChangelogViewOptions = {
  /** Requested locale; any value outside the catalog locales falls back to the default locale. */
  locale?: string | null
  /** Public URL of a media key, e.g. `(key) => \`/api/changelog/media/${key}\``. */
  mediaUrl: (key: string) => string
}

/**
 * Localize a validated catalog for one locale. Text missing or blank in that
 * locale falls back to the default locale, which validation guarantees.
 */
export function changelogView<L extends string>(
  catalog: ChangelogCatalog<L>,
  options: ChangelogViewOptions,
): ChangelogView {
  const requested = options.locale ?? ''
  const locale: string = (catalog.locales as readonly string[]).includes(requested)
    ? requested
    : catalog.defaultLocale
  const pick = (text: ChangelogText<L>) =>
    resolveChangelogText(text, locale, catalog.defaultLocale) ?? ''

  return {
    locale,
    releases: catalog.releases.map((release, index) => ({
      id: release.id,
      anchor: releaseAnchor(release.version),
      version: release.version,
      date: release.date,
      latest: index === 0,
      title: pick(release.title),
      ...(release.summary ? { summary: pick(release.summary) } : {}),
      items: release.items.map((item) => ({
        text: pick(item.text).trim(),
        ...(item.category ? { category: item.category } : {}),
      })),
      media: (release.media ?? []).map((media) => {
        // Validation guarantees a parseable key.
        const parsed = parseMediaKey(media.key)!
        return {
          kind: parsed.kind,
          type: parsed.type,
          url: options.mediaUrl(media.key),
          alt: pick(media.alt),
          ...(media.width && media.height ? { width: media.width, height: media.height } : {}),
          ...(media.poster ? { posterUrl: options.mediaUrl(media.poster) } : {}),
        }
      }),
    })),
  }
}
