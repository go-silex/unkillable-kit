import { ChangelogView } from '@kit/changelog/react'
import { Button, Skeleton } from '@kit/ui'
import { PageHeader } from '../components/app-shell'
import { useChangelog } from '../lib/changelog'
import { useLocale } from '../lib/locale'

export function ChangelogPage() {
  const { m, locale } = useLocale()
  const changelog = useChangelog(locale)

  return (
    <div>
      <PageHeader title={m.changelogTitle} description={m.changelogDesc} />

      {changelog.isPending ? (
        <div className="mx-auto max-w-2xl" role="status">
          <span className="sr-only">{m.loading}</span>
          <Skeleton className="h-40 w-full" />
        </div>
      ) : changelog.isError ? (
        <div className="mx-auto flex max-w-2xl flex-col items-center gap-3 rounded-lg border border-dashed border-destructive/40 py-8 text-center">
          <p className="text-sm font-medium text-destructive" role="alert">
            {m.loadFailed}
          </p>
          <Button variant="secondary" size="sm" onClick={() => void changelog.refetch()}>
            {m.retry}
          </Button>
        </div>
      ) : (
        <ChangelogView
          view={changelog.data}
          messages={{
            versions: m.changelogVersions,
            latest: m.changelogLatest,
            empty: m.changelogEmpty,
            categories: {
              new: m.changelogNew,
              improved: m.changelogImproved,
              fixed: m.changelogFixed,
            },
            mediaUnavailable: m.changelogMediaUnavailable,
          }}
        />
      )}
    </div>
  )
}
