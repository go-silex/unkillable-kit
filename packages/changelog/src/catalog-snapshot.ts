import type {
  ChangelogCatalog,
  ChangelogInput,
  ChangelogItem,
  ChangelogMedia,
  ChangelogRelease,
  ChangelogText,
} from './catalog'

// Invalid scalars stay invalid without retaining objects that could run coercion hooks.
function scalar<T>(value: T): T {
  const type = typeof value
  return type === 'object' || type === 'function' || type === 'symbol' ? (null as T) : value
}

function copyArray<T>(values: readonly T[], copy: (value: T) => T): readonly T[] {
  if (!Array.isArray(values)) return values
  const length = values.length
  const result: T[] = []
  for (let i = 0; i < length; i++) result.push(copy(values[i]))
  return result
}

function copyText<L extends string>(text: ChangelogText<L>): ChangelogText<L> {
  if (text === null || typeof text !== 'object' || Array.isArray(text)) return text
  const copy: Partial<Record<string, string>> = Object.create(null)
  for (const locale of Object.keys(text)) copy[locale] = scalar(text[locale as L])
  return copy as ChangelogText<L>
}

function copyItem<L extends string>(item: ChangelogItem<L>): ChangelogItem<L> {
  if (item === null || typeof item !== 'object' || Array.isArray(item)) return item
  const { text, category } = item
  return { text: copyText(text), ...(category === undefined ? {} : { category: scalar(category) }) }
}

function copyMedia<L extends string>(media: ChangelogMedia<L>): ChangelogMedia<L> {
  if (media === null || typeof media !== 'object' || Array.isArray(media)) return media
  const { key, alt, width, height, poster } = media
  return {
    key: scalar(key),
    alt: copyText(alt),
    ...(width === undefined ? {} : { width: scalar(width) }),
    ...(height === undefined ? {} : { height: scalar(height) }),
    ...(poster === undefined ? {} : { poster: scalar(poster) }),
  }
}

function copyRelease<L extends string>(release: ChangelogRelease<L>): ChangelogRelease<L> {
  if (release === null || typeof release !== 'object' || Array.isArray(release)) return release
  const { id, version, date, title, summary, items, media } = release
  return {
    id: scalar(id),
    version: scalar(version),
    date: scalar(date),
    title: copyText(title),
    ...(summary === undefined ? {} : { summary: copyText(summary) }),
    items: copyArray(items, copyItem),
    ...(media === undefined ? {} : { media: copyArray(media, copyMedia) }),
  }
}

export function snapshotCatalog<L extends string>(input: ChangelogInput<L>): ChangelogInput<L> {
  const { locales, defaultLocale, releases } = input
  return {
    locales: copyArray(locales, scalar),
    defaultLocale: scalar(defaultLocale),
    releases: copyArray(releases, copyRelease),
  }
}

function freezeRelease(release: ChangelogRelease): void {
  Object.freeze(release.title)
  if (release.summary !== undefined) Object.freeze(release.summary)
  for (const item of release.items) {
    Object.freeze(item.text)
    Object.freeze(item)
  }
  Object.freeze(release.items)
  if (release.media !== undefined) {
    for (const media of release.media) {
      Object.freeze(media.alt)
      Object.freeze(media)
    }
    Object.freeze(release.media)
  }
  Object.freeze(release)
}

export function finalizeCatalog<L extends string>(
  locales: L[],
  defaultLocale: L,
  releases: ChangelogRelease<L>[],
): ChangelogCatalog<L> {
  releases.sort((a, b) => {
    if (a.date !== b.date) return a.date < b.date ? 1 : -1
    if (a.id === b.id) return 0
    return a.id < b.id ? -1 : 1
  })
  const mediaKeys = new Set<string>()
  for (const release of releases) {
    freezeRelease(release)
    for (const media of release.media ?? []) {
      mediaKeys.add(media.key)
      if (media.poster !== undefined) mediaKeys.add(media.poster)
    }
  }
  return Object.freeze({
    locales: Object.freeze(locales),
    defaultLocale,
    releases: Object.freeze(releases),
    mediaKeys: Object.freeze([...mediaKeys].sort()),
  })
}
