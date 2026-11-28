import { changelogViewSchema } from '@kit/changelog'
import { useQuery } from '@tanstack/react-query'
import { apiFetch } from './api'

export function useChangelog(locale: string) {
  return useQuery({
    queryKey: ['changelog', locale],
    queryFn: ({ signal }) =>
      apiFetch(`/api/changelog?locale=${encodeURIComponent(locale)}`, {
        parse: changelogViewSchema.parse,
        signal,
      }),
  })
}
