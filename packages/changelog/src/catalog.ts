import { finalizeCatalog, snapshotCatalog } from './catalog-snapshot'
import { parseMediaKey } from './media'

/** Text per locale; the catalog's default locale is required wherever text is. */
export type ChangelogText<L extends string = string> = Readonly<Partial<Record<L, string>>>

export const CHANGELOG_CATEGORIES = ['new', 'improved', 'fixed'] as const
export type ChangelogCategory = (typeof CHANGELOG_CATEGORIES)[number]

export type ChangelogItem<L extends string = string> = {
  readonly text: ChangelogText<L>
  readonly category?: ChangelogCategory
}

export type ChangelogMedia<L extends string = string> = {
  /** Content-addressed object key `<sha256>.<ext>`, relative to the Product's media prefix. */
  readonly key: string
  readonly alt: ChangelogText<L>
  /** Intrinsic size in pixels; give both or neither. */
  readonly width?: number
  readonly height?: number
  /** Image key shown before a video plays; videos only. */
  readonly poster?: string
}

export type ChangelogRelease<L extends string = string> = {
  /** Stable slug: lowercase letters, digits and single hyphens. */
  readonly id: string
  readonly version: string
  /** Publication date, `YYYY-MM-DD`. */
  readonly date: string
  readonly title: ChangelogText<L>
  readonly summary?: ChangelogText<L>
  readonly items: readonly ChangelogItem<L>[]
  readonly media?: readonly ChangelogMedia<L>[]
}

export type ChangelogInput<L extends string = string> = {
  readonly locales: readonly L[]
  readonly defaultLocale: L
  readonly releases: readonly ChangelogRelease<L>[]
}

export type ChangelogCatalog<L extends string = string> = {
  readonly locales: readonly L[]
  readonly defaultLocale: L
  /** Newest first: date descending, then id ascending. */
  readonly releases: readonly ChangelogRelease<L>[]
  /** Sorted keys referenced by the catalog, posters included: the only keys a media route serves. */
  readonly mediaKeys: readonly string[]
}

export class ChangelogCatalogError extends Error {
  readonly issues: readonly string[]
  constructor(issues: readonly string[]) {
    super(`Invalid changelog catalog:\n- ${issues.join('\n- ')}`)
    this.name = 'ChangelogCatalogError'
    this.issues = issues
  }
}

const ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const VERSION_PATTERN = /^[0-9A-Za-z][0-9A-Za-z.+-]*$/
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/

/** Fragment id of a release: `1.4.0` → `v1-4-0`, `2.0.0-beta.1` → `v2-0-0-beta-1`. */
export function releaseAnchor(version: string): string {
  return `v${version.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`
}

function isCalendarDate(value: string): boolean {
  const match = DATE_PATTERN.exec(value)
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (month < 1 || month > 12 || day < 1) return false
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  const days = month === 2 ? (leap ? 29 : 28) : [4, 6, 9, 11].includes(month) ? 30 : 31
  return day <= days
}

function isPositiveInteger(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

type Check = (condition: boolean, issue: string) => void

function ownText(text: ChangelogText, locale: string): string | undefined {
  const value = Object.prototype.propertyIsEnumerable.call(text, locale) ? text[locale] : undefined
  return typeof value === 'string' ? value : undefined
}

export function resolveChangelogText(
  text: ChangelogText,
  locale: string,
  defaultLocale: string,
): string | undefined {
  const value = ownText(text, locale)
  return value?.trim() ? value : ownText(text, defaultLocale)
}

function checkText(
  check: Check,
  text: ChangelogText | undefined,
  where: string,
  locales: readonly string[],
  defaultLocale: string,
): text is ChangelogText {
  if (text === null || typeof text !== 'object' || Array.isArray(text)) {
    check(false, `${where}: missing text`)
    return false
  }
  for (const [locale, value] of Object.entries(text)) {
    check(locales.includes(locale), `${where}: unknown locale "${locale}"`)
    check(typeof value === 'string', `${where}.${locale}: not a string`)
  }
  check(
    Boolean(ownText(text, defaultLocale)?.trim()),
    `${where}: missing text for default locale "${defaultLocale}"`,
  )
  return true
}

function checkMedia(
  check: Check,
  media: ChangelogMedia,
  where: string,
  locales: readonly string[],
  defaultLocale: string,
): void {
  const parsed = typeof media.key === 'string' ? parseMediaKey(media.key) : null
  check(
    parsed !== null,
    `${where}.key: key "${media.key}" is not <sha256>.<gif|png|jpg|webp|mp4|webm>`,
  )
  checkText(check, media.alt, `${where}.alt`, locales, defaultLocale)
  if (media.width !== undefined || media.height !== undefined) {
    for (const field of ['width', 'height'] as const) {
      check(
        isPositiveInteger(media[field]),
        `${where}.${field}: width and height must both be positive safe integers`,
      )
    }
  }
  if (media.poster !== undefined) {
    check(parsed?.kind === 'video', `${where}.poster: a poster is only allowed on a video`)
    check(
      typeof media.poster === 'string' && parseMediaKey(media.poster)?.kind === 'image',
      `${where}.poster: poster "${media.poster}" is not an image key`,
    )
  }
}

function checkItems(
  check: Check,
  items: readonly ChangelogItem[],
  where: string,
  locales: readonly string[],
  defaultLocale: string,
): void {
  if (!Array.isArray(items)) {
    check(false, `${where}: must be an array`)
    return
  }
  // The rendered text is the item's identity, including when it falls back.
  const texts = new Map(locales.map((locale) => [locale, new Set<string>()]))
  for (const [i, item] of items.entries()) {
    const path = `${where}[${i}]`
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      check(false, `${path}: must be an object`)
      continue
    }
    check(
      item.category === undefined || CHANGELOG_CATEGORIES.includes(item.category),
      `${path}.category: unknown category "${item.category}"`,
    )
    if (!checkText(check, item.text, `${path}.text`, locales, defaultLocale)) continue
    for (const [locale, seen] of texts) {
      const value = resolveChangelogText(item.text, locale, defaultLocale)?.trim()
      if (!value) continue
      check(!seen.has(value), `${path}.text: duplicate "${locale}" text`)
      seen.add(value)
    }
  }
}

function checkRelease(
  check: Check,
  release: ChangelogRelease,
  where: string,
  locales: readonly string[],
  defaultLocale: string,
): void {
  check(
    typeof release.id === 'string' && ID_PATTERN.test(release.id) && release.id.length <= 100,
    `${where}.id: id "${release.id}" is not a lowercase slug`,
  )
  check(
    typeof release.version === 'string' && VERSION_PATTERN.test(release.version),
    `${where}.version: version "${release.version}" is not a version string`,
  )
  check(
    typeof release.date === 'string' && isCalendarDate(release.date),
    `${where}.date: date "${release.date}" is not a YYYY-MM-DD calendar date`,
  )
  checkText(check, release.title, `${where}.title`, locales, defaultLocale)
  if (release.summary !== undefined) {
    checkText(check, release.summary, `${where}.summary`, locales, defaultLocale)
  }
  checkItems(check, release.items, `${where}.items`, locales, defaultLocale)
  if (release.media === undefined) return
  if (!Array.isArray(release.media)) {
    check(false, `${where}.media: must be an array`)
    return
  }
  const keys = new Set<string>()
  for (const [i, media] of release.media.entries()) {
    const path = `${where}.media[${i}]`
    if (media === null || typeof media !== 'object' || Array.isArray(media)) {
      check(false, `${path}: must be an object`)
      continue
    }
    checkMedia(check, media, path, locales, defaultLocale)
    check(!keys.has(media.key), `${path}.key: duplicate key "${media.key}"`)
    keys.add(media.key)
  }
}

/**
 * Validate and freeze a changelog catalog. Every problem is collected, then one
 * {@link ChangelogCatalogError} lists them all, so a Product test shows the full
 * list instead of the first failure.
 */
export function defineChangelog<L extends string>(input: ChangelogInput<L>): ChangelogCatalog<L> {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new ChangelogCatalogError(['catalog: must be an object'])
  }
  const { locales, defaultLocale, releases } = snapshotCatalog(input)
  if (!(Array.isArray(locales) && Array.isArray(releases))) {
    const issues = []
    if (!Array.isArray(locales)) issues.push('locales: must be an array')
    if (!Array.isArray(releases)) issues.push('releases: must be an array')
    throw new ChangelogCatalogError(issues)
  }
  const issues: string[] = []
  const check: Check = (condition, issue) => {
    if (!condition) issues.push(issue)
  }
  check(locales.length > 0, 'locales: at least one locale is required')
  check(new Set(locales).size === locales.length, 'locales: duplicate locale')
  for (const [i, locale] of locales.entries()) {
    check(typeof locale === 'string', `locales[${i}]: not a string`)
  }
  check(locales.includes(defaultLocale), `defaultLocale "${defaultLocale}" is not in locales`)

  const ids = new Set<string>()
  const versions = new Set<string>()
  const anchors = new Set<string>()
  for (const [i, release] of releases.entries()) {
    const where = `releases[${i}]`
    if (release === null || typeof release !== 'object' || Array.isArray(release)) {
      check(false, `${where}: must be an object`)
      continue
    }
    checkRelease(check, release, where, locales, defaultLocale)
    check(!ids.has(release.id), `${where}.id: duplicate id`)
    check(
      !versions.has(release.version),
      `${where}.version: duplicate version "${release.version}"`,
    )
    const anchor = releaseAnchor(String(release.version))
    check(
      versions.has(release.version) || !anchors.has(anchor),
      `${where}.version: version anchor "${anchor}" collides with another release`,
    )
    ids.add(release.id)
    versions.add(release.version)
    anchors.add(anchor)
  }
  if (issues.length > 0) throw new ChangelogCatalogError(issues)

  return finalizeCatalog<L>(locales, defaultLocale, releases)
}
