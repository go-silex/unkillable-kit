import { changelogViewSchema } from '@kit/changelog'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { API_BASE, apiFetch } from './api'

const mediaPathPrefix = '/api/changelog/media/'

function resolveMediaUrl(path: string, base: URL): string {
  if (!path.startsWith(mediaPathPrefix)) throw new Error('Invalid changelog media path')

  const url = new URL(path, base)
  if (url.origin !== base.origin || !url.pathname.startsWith(mediaPathPrefix)) {
    throw new Error('Invalid changelog media path')
  }
  return url.href
}

export function useChangelog(locale: string) {
  return useQuery({
    queryKey: ['changelog', locale],
    placeholderData: keepPreviousData,
    queryFn: ({ signal }) =>
      apiFetch(`/api/changelog?locale=${encodeURIComponent(locale)}`, {
        parse: (input) => {
          const view = changelogViewSchema.parse(input)
          const base = new URL(API_BASE || window.location.origin)

          return {
            ...view,
            releases: view.releases.map((release) => ({
              ...release,
              media: release.media.map((media) => ({
                ...media,
                url: resolveMediaUrl(media.url, base),
                ...(media.posterUrl === undefined
                  ? {}
                  : { posterUrl: resolveMediaUrl(media.posterUrl, base) }),
              })),
            })),
          }
        },
        signal,
      }),
  })
}
