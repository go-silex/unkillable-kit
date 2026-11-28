import { changelogViewSchema } from '@kit/changelog'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { API_BASE, apiFetch } from './api'

export function useChangelog(locale: string) {
  return useQuery({
    queryKey: ['changelog', locale],
    placeholderData: keepPreviousData,
    queryFn: ({ signal }) =>
      apiFetch(`/api/changelog?locale=${encodeURIComponent(locale)}`, {
        parse: (input) => {
          const view = changelogViewSchema.parse(input)
          if (!API_BASE) return view

          return {
            ...view,
            releases: view.releases.map((release) => ({
              ...release,
              media: release.media.map((media) => ({
                ...media,
                url: `${API_BASE}${media.url}`,
                ...(media.posterUrl === undefined
                  ? {}
                  : { posterUrl: `${API_BASE}${media.posterUrl}` }),
              })),
            })),
          }
        },
        signal,
      }),
  })
}
