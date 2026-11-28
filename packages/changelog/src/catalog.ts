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
  /** Every object key the catalog references, posters included: the only keys a media route serves. */
  readonly mediaKeys: ReadonlySet<string>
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
  const [year, month, day] = match.slice(1).map(Number) as [number, number, number]
  const date = new Date(Date.UTC(year, month - 1, day))
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  )
}

function isPositiveInteger(value: unknown): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}

type Check = (condition: boolean, issue: string) => void

function checkText(
  check: Check,
  text: ChangelogText | undefined,
  where: string,
  locales: readonly string[],
  defaultLocale: string,
): void {
  if (text === null || typeof text !== 'object') {
    check(false, `${where}: missing text`)
    return
  }
  for (const [locale, value] of Object.entries(text)) {
    check(locales.includes(locale), `${where}: unknown locale "${locale}"`)
    check(typeof value === 'string', `${where}.${locale}: not a string`)
  }
  const fallback = text[defaultLocale]
  check(
    typeof fallback === 'string' && fallback.trim() !== '',
    `${where}: missing text for default locale "${defaultLocale}"`,
  )
}

function checkMedia(
  check: Check,
  media: ChangelogMedia,
  where: string,
  locales: readonly string[],
  defaultLocale: string,
): void {
  const parsed = parseMediaKey(media.key)
  check(parsed !== null, `${where}: key "${media.key}" is not <sha256>.<gif|png|jpg|webp|mp4|webm>`)
  checkText(check, media.alt, `${where}.alt`, locales, defaultLocale)
  const sized = media.width !== undefined || media.height !== undefined
  check(
    !sized || (isPositiveInteger(media.width) && isPositiveInteger(media.height)),
    `${where}: width and height must both be positive integers`,
  )
  if (media.poster !== undefined) {
    check(parsed?.kind === 'video', `${where}: a poster is only allowed on a video`)
    check(
      parseMediaKey(media.poster)?.kind === 'image',
      `${where}: poster "${media.poster}" is not an image key`,
    )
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
    `${where}: id "${release.id}" is not a lowercase slug`,
  )
  check(
    typeof release.version === 'string' && VERSION_PATTERN.test(release.version),
    `${where}: version "${release.version}" is not a version string`,
  )
  check(
    typeof release.date === 'string' && isCalendarDate(release.date),
    `${where}: date "${release.date}" is not a YYYY-MM-DD calendar date`,
  )
  checkText(check, release.title, `${where}.title`, locales, defaultLocale)
  if (release.summary !== undefined) {
    checkText(check, release.summary, `${where}.summary`, locales, defaultLocale)
  }
  check(Array.isArray(release.items), `${where}: items must be an array`)
  // Item text is the item's identity on the page, so it must be unique per locale.
  const texts = new Set<string>()
  for (const [i, item] of (release.items ?? []).entries()) {
    checkText(check, item.text, `${where}.items[${i}]`, locales, defaultLocale)
    check(
      item.category === undefined || CHANGELOG_CATEGORIES.includes(item.category),
      `${where}.items[${i}]: unknown category "${item.category}"`,
    )
    for (const [locale, text] of Object.entries(item.text ?? {})) {
      const entry = `${locale}:${String(text).trim()}`
      check(!texts.has(entry), `${where}.items[${i}]: duplicate "${locale}" text`)
      texts.add(entry)
    }
  }
  const keys = new Set<string>()
  for (const [i, media] of (release.media ?? []).entries()) {
    checkMedia(check, media, `${where}.media[${i}]`, locales, defaultLocale)
    check(!keys.has(media.key), `${where}.media[${i}]: duplicate key "${media.key}"`)
    keys.add(media.key)
  }
}

function compareReleases(a: ChangelogRelease, b: ChangelogRelease): number {
  if (a.date !== b.date) return a.date < b.date ? 1 : -1
  if (a.id === b.id) return 0
  return a.id < b.id ? -1 : 1
}

/**
 * Validate and freeze a changelog catalog. Every problem is collected, then one
 * {@link ChangelogCatalogError} lists them all, so a Product test shows the full
 * list instead of the first failure.
 */
export function defineChangelog<L extends string>(input: ChangelogInput<L>): ChangelogCatalog<L> {
  const issues: string[] = []
  const check: Check = (condition, issue) => {
    if (!condition) issues.push(issue)
  }
  const locales: readonly string[] = input.locales
  check(locales.length > 0, 'locales: at least one locale is required')
  check(new Set(locales).size === locales.length, 'locales: duplicate locale')
  check(
    locales.includes(input.defaultLocale),
    `defaultLocale "${input.defaultLocale}" is not in locales`,
  )

  const ids = new Set<string>()
  const versions = new Set<string>()
  const anchors = new Set<string>()
  const mediaKeys = new Set<string>()
  for (const [i, release] of input.releases.entries()) {
    const where = `releases[${i}] (${release.id})`
    checkRelease(check, release, where, locales, input.defaultLocale)
    check(!ids.has(release.id), `${where}: duplicate id`)
    check(!versions.has(release.version), `${where}: duplicate version "${release.version}"`)
    const anchor = releaseAnchor(String(release.version))
    check(
      versions.has(release.version) || !anchors.has(anchor),
      `${where}: version anchor "${anchor}" collides with another release`,
    )
    ids.add(release.id)
    versions.add(release.version)
    anchors.add(anchor)
    for (const media of release.media ?? []) {
      mediaKeys.add(media.key)
      if (media.poster !== undefined) mediaKeys.add(media.poster)
    }
  }
  if (issues.length > 0) throw new ChangelogCatalogError(issues)

  return Object.freeze({
    locales: Object.freeze([...input.locales]),
    defaultLocale: input.defaultLocale,
    releases: Object.freeze([...input.releases].sort(compareReleases)),
    mediaKeys,
  })
}
