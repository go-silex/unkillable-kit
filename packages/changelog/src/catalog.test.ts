import { describe, expect, it } from 'vitest'
import {
  ChangelogCatalogError,
  type ChangelogInput,
  type ChangelogRelease,
  defineChangelog,
  releaseAnchor,
} from './catalog'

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
    expect([...catalog.mediaKeys].sort()).toEqual([GIF, MP4, PNG].sort())
    expect(Object.isFrozen(catalog.releases)).toBe(true)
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
        expect.stringContaining('id "Bad Id" is not a lowercase slug'),
        expect.stringContaining('version "" is not a version string'),
        expect.stringContaining('date "2026-02-30" is not a YYYY-MM-DD calendar date'),
        expect.stringContaining('title: missing text for default locale "fr"'),
        expect.stringContaining('items[0]: missing text for default locale "fr"'),
        expect.stringContaining('duplicate id'),
        expect.stringContaining('duplicate version "1.0.0"'),
      ]),
    )
  })

  it('rejects versions whose anchors collide', () => {
    const issues = issuesOf(
      input([release({ id: 'a', version: '1.0.0' }), release({ id: 'b', version: '1-0-0' })]),
    )
    expect(issues).toEqual([expect.stringContaining('version anchor "v1-0-0" collides')])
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
      expect.stringContaining('items[1]: duplicate "en" text'),
      expect.stringContaining('items[2]: duplicate "fr" text'),
    ])
  })

  it('rejects unknown locales, categories and a default locale outside the list', () => {
    expect(
      issuesOf({
        locales: ['fr'],
        defaultLocale: 'en',
        releases: [],
      }),
    ).toEqual([expect.stringContaining('defaultLocale "en" is not in locales')])
    const issues = issuesOf(
      input([
        release({
          title: { fr: 'T', de: 'X' } as never,
          items: [{ text: { fr: 'x' }, category: 'misc' as never }],
        }),
      ]),
    )
    expect(issues).toEqual([
      expect.stringContaining('title: unknown locale "de"'),
      expect.stringContaining('items[0]: unknown category "misc"'),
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
          ],
        }),
      ]),
    )
    expect(issues).toEqual([
      expect.stringContaining('media[0]: key "clip.gif" is not'),
      expect.stringContaining('media[1]: key'),
      expect.stringContaining('media[2].alt: missing text for default locale "fr"'),
      expect.stringContaining('media[3]: width and height must both be positive integers'),
      expect.stringContaining('media[4]: a poster is only allowed on a video'),
      expect.stringContaining('media[5]: poster'),
      expect.stringContaining(`media[6]: duplicate key "${GIF}"`),
    ])
  })
})

describe('releaseAnchor', () => {
  it('turns a version into a fragment id', () => {
    expect(releaseAnchor('1.4.0')).toBe('v1-4-0')
    expect(releaseAnchor('2.0.0-Beta.1')).toBe('v2-0-0-beta-1')
  })
})
