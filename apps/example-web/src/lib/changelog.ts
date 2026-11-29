import { type ChangelogView, changelogViewSchema, parseMediaKey } from '@kit/changelog'
import { keepPreviousData, type QueryClient, useQuery, useQueryClient } from '@tanstack/react-query'
import { useSyncExternalStore } from 'react'
import { API_BASE, apiFetch, HttpError } from './api'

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

function isChangelogAccessDenied(error: unknown): boolean {
  return error instanceof HttpError && (error.status === 401 || error.status === 403)
}

function createAccessFence() {
  let deniedAt = 0
  const listeners = new Set<() => void>()
  return {
    snapshot: () => deniedAt,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    deny() {
      deniedAt = Date.now()
      for (const listener of listeners) listener()
    },
  }
}

// A protected 401 can clear QueryCache before React sees the query error.
const accessFences = new WeakMap<QueryClient, ReturnType<typeof createAccessFence>>()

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
  const client = useQueryClient()
  let fence = accessFences.get(client)
  if (!fence) {
    fence = createAccessFence()
    accessFences.set(client, fence)
  }
  const deniedAt = useSyncExternalStore(fence.subscribe, fence.snapshot, fence.snapshot)
  const query = useQuery({
    queryKey: ['changelog', locale],
    placeholderData: deniedAt === 0 ? keepPreviousData : undefined,
    queryFn: async ({ signal }) => {
      try {
        return await apiFetch(`/api/changelog?locale=${encodeURIComponent(locale)}`, {
          parse: parseChangelog,
          signal,
        })
      } catch (error) {
        if (isChangelogAccessDenied(error)) fence.deny()
        throw error
      }
    },
  })
  const accessible = deniedAt === 0 || (!query.isPlaceholderData && query.dataUpdatedAt > deniedAt)
  return {
    data: accessible ? query.data : undefined,
    isError: query.isError,
    isPending: query.isPending,
    refetch: query.refetch,
  }
}
