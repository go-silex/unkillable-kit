import { type ChangelogView, changelogViewSchema, parseMediaKey } from '@kit/changelog'
import { useQuery } from '@tanstack/react-query'
import { API_BASE, apiFetch } from './api'

const mediaPathPrefix = '/api/changelog/media/'

function resolveMediaUrl(path: string): string {
  if (!path.startsWith(mediaPathPrefix)) throw new Error('Invalid changelog media path')

  const key = path.slice(mediaPathPrefix.length)
  const parsed = parseMediaKey(key)
  if (!parsed || key !== `${parsed.hash}.${parsed.extension}`) {
    throw new Error('Invalid changelog media path')
  }
  return `${API_BASE}${path}`
}

function parseChangelog(input: unknown): ChangelogView {
  const view = changelogViewSchema.parse(input)
  return {
    ...view,
    releases: view.releases.map((release) => ({
      ...release,
      media: release.media.map((media) => ({
        ...media,
        url: resolveMediaUrl(media.url),
        ...(media.posterUrl === undefined ? {} : { posterUrl: resolveMediaUrl(media.posterUrl) }),
      })),
    })),
  }
}

export function useChangelog(locale: string) {
  return useQuery<ChangelogView>({
    queryKey: ['changelog', locale],
    queryFn: ({ signal }) =>
      apiFetch(`/api/changelog?locale=${encodeURIComponent(locale)}`, {
        parse: parseChangelog,
        signal,
      }),
  })
}
