import { Badge, Card, CardContent, CardDescription, CardHeader, CardTitle, Skeleton } from '@kit/ui'
import { useQuery } from '@tanstack/react-query'
import { PageHeader } from '../../components/app-shell'
import { LoadError } from '../../components/load-error'
import { apiFetch } from '../../lib/api'
import { useLocale } from '../../lib/locale'

/** Matches `platformModulesService.listPlatformPublic` wire shape. */
type PlatformModuleState = {
  available: boolean
  configured: boolean
  configPath: string
}

type PlatformModulesResponse = {
  modules: Record<string, PlatformModuleState>
  requestId: string
}

function PlatformModuleRow({
  moduleId,
  mod,
  labels,
}: {
  moduleId: string
  mod: PlatformModuleState
  labels: {
    notConfigured: string
    errIntegration: string
    on: string
    off: string
  }
}) {
  return (
    <li className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm">
      <div className="min-w-0">
        <div className="font-mono text-xs">{moduleId}</div>
        {mod.configPath ? (
          <div className="truncate text-xs text-muted-foreground">{mod.configPath}</div>
        ) : null}
      </div>
      <div className="flex items-center gap-1.5">
        {mod.configured ? null : (
          <Badge variant="outline" className="text-[10px]" title={labels.errIntegration}>
            {labels.notConfigured}
          </Badge>
        )}
        <Badge variant={mod.available ? 'secondary' : 'outline'} className="text-[10px]">
          {mod.available ? labels.on : labels.off}
        </Badge>
      </div>
    </li>
  )
}

export function AdminModulesPage() {
  const { m } = useLocale()

  const modules = useQuery({
    queryKey: ['platform-modules'],
    queryFn: () => apiFetch<PlatformModulesResponse>('/api/platform/modules'),
  })

  const entries = Object.entries(modules.data?.modules ?? {})

  return (
    <div>
      <PageHeader title={m.navModules} description={m.shellAdminSubtitle} />

      <Card>
        <CardHeader>
          <CardTitle className="text-base">{m.navModules}</CardTitle>
          <CardDescription>{m.modulesDesc}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-2">
          {modules.isLoading ? (
            <Skeleton className="h-16 w-full" />
          ) : modules.isError ? (
            <LoadError m={m} error={modules.error} onRetry={() => void modules.refetch()} />
          ) : entries.length === 0 ? (
            <p className="text-sm text-muted-foreground">{m.empty}</p>
          ) : (
            <ul className="divide-y divide-border rounded-lg border border-border">
              {entries.map(([moduleId, mod]) => (
                <PlatformModuleRow
                  key={moduleId}
                  moduleId={moduleId}
                  mod={mod}
                  labels={{
                    notConfigured: m.moduleNotConfigured,
                    errIntegration: m.errIntegrationNotConfigured,
                    on: m.moduleOn,
                    off: m.moduleOff,
                  }}
                />
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
