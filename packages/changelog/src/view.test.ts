import { describe, expect, expectTypeOf, it } from 'vitest'
import { defineChangelog } from './catalog'
import type { ChangelogMediaType } from './media'
import { type ChangelogMediaView, changelogView, changelogViewSchema } from './view'

const GIF = `${'a'.repeat(64)}.gif`
const MP4 = `${'b'.repeat(64)}.mp4`
const PNG = `${'c'.repeat(64)}.png`

const catalog = defineChangelog({
  locales: ['fr', 'en'],
  defaultLocale: 'fr',
  releases: [
    {
      id: 'older',
      version: '1.0.0',
      date: '2026-10-01',
      title: { fr: 'Ancienne', en: 'Older' },
      items: [],
    },
    {
      id: 'newer',
      version: '1.1.0',
      date: '2026-11-01',
      title: { fr: 'Récente', en: '  ' },
      summary: { fr: 'Résumé', en: 'Summary' },
      items: [
        { text: { fr: 'Nouveau', en: ' New ' }, category: 'new' },
        { text: { fr: ' Sans catégorie ', en: ' ' } },
      ],
      media: [
        { key: GIF, alt: { fr: 'Animation', en: 'Animation EN' }, width: 640, height: 360 },
        { key: MP4, alt: { fr: 'Vidéo' }, poster: PNG },
      ],
    },
  ],
})

const mediaUrl = (key: string) => `/api/changelog/media/${key}`

describe('changelogView', () => {
  it('preserves the media MIME type union in the DTO', () => {
    expectTypeOf<ChangelogMediaView['type']>().toEqualTypeOf<ChangelogMediaType>()
  })

  it('localizes, marks the latest release and builds media URLs', () => {
    const view = changelogView(catalog, { locale: 'en', mediaUrl })
    expect(changelogViewSchema.parse(view)).toEqual(view)
    expect(view.locale).toBe('en')
    expect(view.releases.map((r) => [r.anchor, r.latest])).toEqual([
      ['v1-1-0', true],
      ['v1-0-0', false],
    ])
    const [newer] = view.releases
    expect(newer).toMatchObject({
      id: 'newer',
      version: '1.1.0',
      date: '2026-11-01',
      title: 'Récente',
      summary: 'Summary',
      items: [{ text: 'New', category: 'new' }, { text: 'Sans catégorie' }],
    })
    expect(newer?.media).toEqual([
      {
        kind: 'image',
        type: 'image/gif',
        url: `/api/changelog/media/${GIF}`,
        alt: 'Animation EN',
        width: 640,
        height: 360,
      },
      {
        kind: 'video',
        type: 'video/mp4',
        url: `/api/changelog/media/${MP4}`,
        alt: 'Vidéo',
        posterUrl: `/api/changelog/media/${PNG}`,
      },
    ])
    expect(view.releases[1]).not.toHaveProperty('summary')
  })

  it.each([undefined, null, 'de', ''])('falls back to the default locale for %s', (locale) => {
    const view = changelogView(catalog, { locale, mediaUrl })
    expect(view.locale).toBe('fr')
    expect(view.releases[0]?.items[0]?.text).toBe('Nouveau')
  })

  it('uses the same materialized media key for validation, the allowlist and the DTO', () => {
    let reads = 0
    const snapshot = defineChangelog({
      locales: ['en'],
      defaultLocale: 'en',
      releases: [
        {
          id: 'first',
          version: '1.0.0',
          date: '2026-01-01',
          title: { en: 'First' },
          items: [],
          media: [
            {
              get key() {
                return ++reads === 1 ? GIF : 'invalid.gif'
              },
              alt: { en: 'Preview' },
            },
          ],
        },
      ],
    })
    expect(snapshot.mediaKeys).toEqual([GIF])
    expect(changelogView(snapshot, { mediaUrl }).releases[0]?.media[0]?.url).toBe(mediaUrl(GIF))
    expect(reads).toBe(1)
  })

  it('rejects duplicate item text within a release but permits reuse across releases', () => {
    const view = changelogView(catalog, { locale: 'en', mediaUrl })
    const [newer, older] = view.releases
    const items = [{ text: 'New' }]
    expect(
      changelogViewSchema.safeParse({ ...view, releases: [newer, { ...older, items }] }).success,
    ).toBe(true)
    const duplicate = { ...newer, items: [...items, { text: 'New', category: 'fixed' }] }
    const result = changelogViewSchema.safeParse({ ...view, releases: [duplicate, older] })
    expect(result.error?.issues).toEqual([
      { code: 'custom', message: 'Duplicate item text', path: ['releases', 0, 'items', 1, 'text'] },
    ])
  })

  it('returns an empty list for an empty catalog', () => {
    const empty = defineChangelog({ locales: ['en'], defaultLocale: 'en', releases: [] })
    expect(changelogView(empty, { mediaUrl })).toEqual({ locale: 'en', releases: [] })
  })
})
