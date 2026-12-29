import { Badge, Card, CardContent, CardDescription, CardHeader, CardTitle, Skeleton } from '@kit/ui'
import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { PageHeader } from '../../components/app-shell'
import { LoadError } from '../../components/load-error'
import { apiFetch } from '../../lib/api'
import { useLocale } from '../../lib/locale'
import { orgRoleLabel } from '../../lib/org-role'

export type OrgRow = {
  id: string
  name: string
  slug: string
  kind: string
  status: string
  role: string | null
}

export type OrgsResponse = { orgs: OrgRow[] }

export function AdminOrgsPage() {
  const { m } = useLocale()

  const orgs = useQuery({
    queryKey: ['orgs'],
    queryFn: () => apiFetch<OrgsResponse>('/api/orgs'),
  })

  return (
    <div>
      <PageHeader title={m.navOrgs} description={m.adminOrgsDesc} />

      <Card>
        <CardHeader>
          <CardTitle className="text-base">{m.navOrgs}</CardTitle>
          <CardDescription>
            {orgs.isLoading ? m.loading : orgs.data ? `${orgs.data.orgs.length} org(s)` : null}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-2">
          {orgs.isLoading ? (
            <Skeleton className="h-16 w-full" />
          ) : orgs.isLoadingError ? (
            <LoadError m={m} error={orgs.error} onRetry={() => void orgs.refetch()} />
          ) : orgs.data?.orgs.length === 0 ? (
            <p className="text-sm text-muted-foreground">{m.orgPickerEmpty}</p>
          ) : (
            <ul className="divide-y divide-border rounded-lg border border-border">
              {orgs.data?.orgs.map((o) => (
                <li
                  key={o.id}
                  className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm"
                >
                  <div>
                    <div className="font-medium">{o.name}</div>
                    <div className="text-xs text-muted-foreground">
                      {o.slug} · {o.kind} · {o.status}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    {o.role ? (
                      <Badge variant="secondary" className="text-[10px]">
                        {orgRoleLabel(o.role, m)}
                      </Badge>
                    ) : (
                      <Badge variant="outline" className="text-[10px]">
                        {m.orgCatalogueBadge}
                      </Badge>
                    )}
                    {o.role ? (
                      <Link to="/app" className="text-xs font-medium text-primary hover:underline">
                        {m.switchToApp} →
                      </Link>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
