import { Button, Card, CardContent, CardHeader, CardTitle } from '@kit/ui'
import { useMutation, useQuery } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { useState } from 'react'
import { toast } from 'sonner'
import { apiErrorToMessage, apiFetch } from '../lib/api'
import { switchImpersonation } from '../lib/impersonation'
import { useLocale } from '../lib/locale'

type Subject = { id: string; name: string }

export type RepresentationEligibility = { subjects: Subject[]; requestId: string }
export type RepresentationConfirmation = { confirmationId: string }

export function OrganizationRepresentationCard({
  orgId,
  orgName,
}: {
  orgId: string
  orgName: string
}) {
  const { m } = useLocale()
  const navigate = useNavigate()
  const [selected, setSelected] = useState<Subject | null>(null)
  const eligibility = useQuery({
    queryKey: ['organization-representation-eligibility', orgId],
    queryFn: ({ signal }) =>
      apiFetch<RepresentationEligibility>(
        `/api/organization-representation/eligibility?organizationId=${encodeURIComponent(orgId)}`,
        { signal },
      ),
    retry: false,
  })
  const start = useMutation({
    mutationFn: async (subject: Subject) => {
      const selection = { organizationId: orgId, subjectUserId: subject.id, mode: 'read' as const }
      const confirmation = await apiFetch<RepresentationConfirmation>(
        '/api/organization-representation/confirm',
        {
          method: 'POST',
          body: JSON.stringify(selection),
        },
      )
      await switchImpersonation(
        'start',
        { ...selection, confirmationId: confirmation.confirmationId },
        { organizationId: orgId, subject },
      )
    },
    onSuccess: () => void navigate({ to: '/app/tasks' }),
    onError: (error) => toast.error(m.error, { description: apiErrorToMessage(error, m) }),
  })
  if (!eligibility.data?.subjects.length) return null
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{m.representationTitle}</CardTitle>
      </CardHeader>
      <CardContent>
        {selected ? (
          <div className="space-y-3">
            <p>{m.representationApp}: Example App</p>
            <p>
              {m.impersonationOrganization}: {orgName}
            </p>
            <p>
              {m.impersonationSubject}: {selected.name} · {m.representationSubjectId}: {selected.id}
            </p>
            <p>
              {m.impersonationMode}: {m.impersonationReadMode}
            </p>
            <div className="flex gap-2">
              <Button
                type="button"
                disabled={start.isPending}
                onClick={() => start.mutate(selected)}
              >
                {m.representationConfirm}
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={start.isPending}
                onClick={() => setSelected(null)}
              >
                {m.representationCancel}
              </Button>
            </div>
          </div>
        ) : (
          <ul className="space-y-2">
            {eligibility.data.subjects.map((subject) => (
              <li key={subject.id} className="flex items-center justify-between gap-2">
                <span>
                  {subject.name} · {m.representationSubjectId}: {subject.id}
                </span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setSelected(subject)}
                >
                  {m.impersonationStart}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  )
}
