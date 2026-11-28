import type { ChangelogRelease, ChangelogText } from './catalog'

function copyText<L extends string>(text: ChangelogText<L>): ChangelogText<L> {
  return Object.freeze(Object.fromEntries(Object.entries(text))) as ChangelogText<L>
}

export function snapshotRelease<L extends string>(
  release: ChangelogRelease<L>,
): ChangelogRelease<L> {
  const { id, version, date, title, summary, items, media } = release
  return Object.freeze({
    id,
    version,
    date,
    title: copyText(title),
    ...(summary === undefined ? {} : { summary: copyText(summary) }),
    items: Object.freeze(
      items.map(({ text, category }) =>
        Object.freeze({ text: copyText(text), ...(category === undefined ? {} : { category }) }),
      ),
    ),
    ...(media === undefined
      ? {}
      : {
          media: Object.freeze(
            media.map(({ key, alt, width, height, poster }) =>
              Object.freeze({
                key,
                alt: copyText(alt),
                ...(width === undefined ? {} : { width }),
                ...(height === undefined ? {} : { height }),
                ...(poster === undefined ? {} : { poster }),
              }),
            ),
          ),
        }),
  })
}
