import { Button, Card, CardContent, CardHeader, CardTitle } from '@kit/ui'
import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { apiFetch } from '../lib/api'
import { useLocale } from '../lib/locale'

type JournalPage = {
  items: { actorName: string; startedAt: number }[]
  nextCursor: string | null
  requestId: string
}

function journalEntries(items: JournalPage['items'], locale: string) {
  // Entries deliberately have no IDs. Equal display values remain separate entries.
  const occurrences = new Map<string, number>()
  return items.map(({ actorName, startedAt }) => {
    const value = JSON.stringify([startedAt, actorName])
    const occurrence = (occurrences.get(value) ?? 0) + 1
    occurrences.set(value, occurrence)
    return (
      <li key={`${value}:${occurrence}`}>
        {actorName} · {new Date(startedAt).toLocaleString(locale)}
      </li>
    )
  })
}

export function RepresentationJournal() {
  const { m, locale } = useLocale()
  const [cursors, setCursors] = useState<(string | null)[]>([null])
  const cursor = cursors[cursors.length - 1]
  const query = useQuery({
    queryKey: ['representation-journal', cursor],
    queryFn: ({ signal }) => {
      const params = new URLSearchParams({ limit: '20' })
      if (cursor) params.set('cursor', cursor)
      return apiFetch<JournalPage>(`/api/me/representation-journal?${params}`, { signal })
    },
    retry: false,
  })
  const nextCursor = query.data?.nextCursor
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{m.representationJournal}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        {query.isLoading ? (
          <p>{m.loading}</p>
        ) : query.isError ? (
          <div>
            <p>{m.loadFailed}</p>
            <Button type="button" variant="outline" onClick={() => void query.refetch()}>
              {m.retry}
            </Button>
          </div>
        ) : query.data?.items.length ? (
          <ul className="space-y-2">{journalEntries(query.data.items, locale)}</ul>
        ) : (
          <p>{m.representationJournalEmpty}</p>
        )}
        <div className="flex gap-2">
          {cursors.length > 1 ? (
            <Button
              type="button"
              variant="outline"
              onClick={() => setCursors((value) => value.slice(0, -1))}
            >
              {m.representationJournalPrevious}
            </Button>
          ) : null}
          {nextCursor ? (
            <Button
              type="button"
              variant="outline"
              onClick={() => setCursors((value) => [...value, nextCursor])}
            >
              {m.representationJournalNext}
            </Button>
          ) : null}
        </div>
      </CardContent>
    </Card>
  )
}
