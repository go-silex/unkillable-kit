import { describe, expect, it } from 'vitest'
import {
  ChangelogCatalogError,
  type ChangelogInput,
  type ChangelogRelease,
  defineChangelog,
  releaseAnchor,
} from './catalog'
import { changelogView } from './view'

const GIF = `${'a'.repeat(64)}.gif`
const MP4 = `${'b'.repeat(64)}.mp4`
const PNG = `${'c'.repeat(64)}.png`

function release(overrides: Partial<ChangelogRelease<'fr' | 'en'>> = {}) {
  return {
    id: 'first',
    version: '1.0.0',
    date: '2026-11-01',
    title: { fr: 'Premier', en: 'First' },
    items: [{ text: { fr: 'Une ligne' }, category: 'new' }],
    ...overrides,
  } satisfies ChangelogRelease<'fr' | 'en'>
}

function input(releases: ChangelogRelease<'fr' | 'en'>[]): ChangelogInput<'fr' | 'en'> {
  return { locales: ['fr', 'en'], defaultLocale: 'fr', releases }
}

function issuesOf(value: ChangelogInput<string>): readonly string[] {
  try {
    defineChangelog(value)
  } catch (error) {
    if (error instanceof ChangelogCatalogError) return error.issues
    throw error
  }
  return []
}

describe('defineChangelog', () => {
  it('sorts newest first, then by id, and collects every media key', () => {
    const catalog = defineChangelog(
      input([
        release({ id: 'old', version: '1.0.0', date: '2026-01-02' }),
        release({
          id: 'same-b',
          version: '1.2.0',
          date: '2026-03-01',
          media: [{ key: GIF, alt: { fr: 'a' } }],
        }),
        release({
          id: 'same-a',
          version: '1.1.0',
          date: '2026-03-01',
          media: [{ key: MP4, alt: { fr: 'v' }, poster: PNG }],
        }),
      ]),
    )
    expect(catalog.releases.map((r) => r.id)).toEqual(['same-a', 'same-b', 'old'])
    expect(catalog.mediaKeys).toEqual([GIF, MP4, PNG])
    expect(Object.isFrozen(catalog.releases)).toBe(true)
  })

  it('keeps only known fields in an immutable snapshot detached from the author input', () => {
    const item = {
      text: { fr: 'Une ligne' },
      category: 'fixed',
      internal: 'not catalogued',
    } as const
    const asset = { key: MP4, alt: { fr: 'Vidéo' }, poster: PNG, width: 10, height: 20, bytes: 42 }
    const source = {
      ...release(),
      title: { fr: 'Premier' },
      summary: { fr: 'Résumé' },
      items: [item],
      media: [asset],
      internal: true,
    }
    const catalog = defineChangelog(input([source]))
    const options = { mediaUrl: (key: string) => `/media/${key}` }
    const originalView = changelogView(catalog, options)
    source.title.fr = 'Changed'
    source.summary.fr = 'Changed'
    asset.key = GIF
    asset.alt.fr = 'Changed'
    source.items.length = 0
    source.media.length = 0

    const [snapshot] = catalog.releases
    expect(snapshot).toEqual({
      id: 'first',
      version: '1.0.0',
      date: '2026-11-01',
      title: { fr: 'Premier' },
      summary: { fr: 'Résumé' },
      items: [{ text: { fr: 'Une ligne' }, category: 'fixed' }],
      media: [{ key: MP4, alt: { fr: 'Vidéo' }, poster: PNG, width: 10, height: 20 }],
    })
    for (const value of [
      catalog,
      catalog.locales,
      snapshot,
      snapshot?.title,
      snapshot?.summary,
      snapshot?.items,
      snapshot?.items[0],
      snapshot?.items[0]?.text,
      snapshot?.media,
      snapshot?.media?.[0],
      snapshot?.media?.[0]?.alt,
    ]) {
      expect(Object.isFrozen(value)).toBe(true)
    }
    expect(changelogView(catalog, options)).toEqual(originalView)
    expect(() => (catalog.mediaKeys as string[]).push(GIF)).toThrow(TypeError)
    expect(catalog.mediaKeys).toEqual([MP4, PNG])
  })

  it('accepts an empty catalog', () => {
    expect(defineChangelog(input([])).releases).toEqual([])
  })

  it('reports every problem at once', () => {
    const issues = issuesOf(
      input([
        release({ id: 'Bad Id', version: '', date: '2026-02-30', title: { en: 'Only English' } }),
        release({ id: 'dup', items: [{ text: { fr: ' ' } }] }),
        release({ id: 'dup', version: '1.0.0' }),
      ]),
    )
    expect(issues).toEqual(
      expect.arrayContaining([
        'releases[0].id: id "Bad Id" is not a lowercase slug',
        'releases[0].version: version "" is not a version string',
        'releases[0].date: date "2026-02-30" is not a YYYY-MM-DD calendar date',
        'releases[0].title: missing text for default locale "fr"',
        'releases[1].items[0].text: missing text for default locale "fr"',
        'releases[2].id: duplicate id',
        'releases[2].version: duplicate version "1.0.0"',
      ]),
    )
  })

  it('collects malformed collection and text-map issues with other release issues', () => {
    const issues = issuesOf(
      input([
        release({
          items: {} as never,
          title: [] as never,
          media: [{ key: GIF, alt: '' as never }, [] as never],
        }),
        release({
          id: 'second',
          version: '2.0.0',
          media: null as never,
          items: [
            { text: null as never },
            { text: false as never },
            null as never,
            { text: { fr: 'Texte' }, category: 'unknown' as never },
          ],
        }),
      ]),
    )
    expect(issues).toEqual([
      'releases[0].title: missing text',
      'releases[0].items: must be an array',
      'releases[0].media[0].alt: missing text',
      'releases[0].media[1]: must be an object',
      'releases[1].items[0].text: missing text',
      'releases[1].items[1].text: missing text',
      'releases[1].items[2]: must be an object',
      'releases[1].items[3].category: unknown category "unknown"',
      'releases[1].media: must be an array',
    ])
  })

  it.each(['0099-01-01', '2000-02-29', '2028-02-29'])('accepts calendar date %s', (date) => {
    expect(defineChangelog(input([release({ date })])).releases[0]?.date).toBe(date)
  })

  it.each(['1900-02-29', '2026-02-29', '2026-13-01'])('rejects calendar date %s', (date) => {
    expect(issuesOf(input([release({ date })]))).toEqual([
      `releases[0].date: date "${date}" is not a YYYY-MM-DD calendar date`,
    ])
  })

  it('rejects versions whose anchors collide', () => {
    const issues = issuesOf(
      input([release({ id: 'a', version: '1.0.0' }), release({ id: 'b', version: '1-0-0' })]),
    )
    expect(issues).toEqual([
      'releases[1].version: version anchor "v1-0-0" collides with another release',
    ])
  })

  it('rejects two items with the same text in one locale', () => {
    const issues = issuesOf(
      input([
        release({
          items: [
            { text: { fr: 'Un', en: 'Same' } },
            { text: { fr: 'Deux', en: 'Same ' } },
            { text: { fr: 'Un' } },
          ],
        }),
      ]),
    )
    expect(issues).toEqual([
      'releases[0].items[1].text: duplicate "en" text',
      'releases[0].items[2].text: duplicate "fr" text',
    ])
  })

  it.each([undefined, ' '])('rejects duplicate resolved text when a translation is %s', (en) => {
    const fallback = en === undefined ? { fr: ' Shared ' } : { fr: ' Shared ', en }
    const issues = issuesOf(
      input([
        release({
          items: [{ text: { fr: 'Premier', en: 'Shared' } }, { text: fallback }],
        }),
      ]),
    )
    expect(issues).toEqual(['releases[0].items[1].text: duplicate "en" text'])
  })

  it.each([
    [
      [],
      'fr',
      ['locales: at least one locale is required', 'defaultLocale "fr" is not in locales'],
    ],
    [['fr', 'fr'], 'fr', ['locales: duplicate locale']],
    [['fr'], 'en', ['defaultLocale "en" is not in locales']],
  ])('validates locale declarations %j with default %s', (locales, defaultLocale, issues) => {
    expect(issuesOf({ locales, defaultLocale, releases: [] })).toEqual(issues)
  })

  it('rejects unknown locales, non-string translations and invalid categories', () => {
    const issues = issuesOf(
      input([
        release({
          title: { fr: 'T', en: 42, de: 'X' } as never,
          items: [{ text: { fr: 'x' }, category: 'misc' as never }],
        }),
      ]),
    )
    expect(issues).toEqual([
      'releases[0].title.en: not a string',
      'releases[0].title: unknown locale "de"',
      'releases[0].items[0].category: unknown category "misc"',
    ])
  })

  it('checks media keys, alt text, size and posters', () => {
    const issues = issuesOf(
      input([
        release({
          media: [
            { key: 'clip.gif', alt: { fr: 'x' } },
            { key: `${'d'.repeat(64)}.svg`, alt: { fr: 'x' } },
            { key: GIF, alt: { en: 'no default' } },
            { key: PNG, alt: { fr: 'x' }, width: 10 },
            { key: `${'e'.repeat(64)}.webp`, alt: { fr: 'x' }, poster: PNG },
            { key: MP4, alt: { fr: 'x' }, poster: `${'f'.repeat(64)}.webm` },
            { key: GIF, alt: { fr: 'again' } },
            { key: `${'8'.repeat(64)}.gif`, alt: { fr: 'x' }, width: 2 ** 53, height: -1 },
          ],
        }),
      ]),
    )
    expect(issues).toEqual([
      expect.stringContaining('releases[0].media[0].key: key "clip.gif" is not'),
      expect.stringContaining('releases[0].media[1].key: key'),
      'releases[0].media[2].alt: missing text for default locale "fr"',
      'releases[0].media[3].height: width and height must both be positive safe integers',
      'releases[0].media[4].poster: a poster is only allowed on a video',
      expect.stringContaining('releases[0].media[5].poster: poster'),
      `releases[0].media[6].key: duplicate key "${GIF}"`,
      'releases[0].media[7].width: width and height must both be positive safe integers',
      'releases[0].media[7].height: width and height must both be positive safe integers',
    ])
  })
})

describe('releaseAnchor', () => {
  it('turns a version into a fragment id', () => {
    expect(releaseAnchor('1.4.0')).toBe('v1-4-0')
    expect(releaseAnchor('2.0.0-Beta.1')).toBe('v2-0-0-beta-1')
  })
})
