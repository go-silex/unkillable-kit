import { isPlatformRole } from '@kit/auth'
import {
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Input,
  Label,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@kit/ui'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { toast } from 'sonner'
import { apiErrorToMessage, apiFetch } from '../../lib/api'
import { hasPlatformRole, type PlatformRole, useMe } from '../../lib/auth'
import { useLocale } from '../../lib/locale'
import { type CreateAdminUserValues, createAdminUserSchema } from '../../lib/schemas'
import type { OrgsResponse } from './orgs'

/** Form-only: '' is the unassigned choice, sent as null. */
type PlatformRoleSelection = PlatformRole | ''

const orgRoleItems = [
  { value: 'member', label: 'member' },
  { value: 'admin', label: 'admin' },
  { value: 'reader', label: 'reader' },
]

function tryParseCreateAdminUser(
  input: {
    email: string
    name: string
    platformRole: PlatformRoleSelection
    orgId: string
    orgRole: string
    canAssignPlatformRole: boolean
  },
  m: ReturnType<typeof useLocale>['m'],
): CreateAdminUserValues | null {
  const orgId = input.orgId.trim()
  const parsed = createAdminUserSchema.safeParse({
    email: input.email,
    name: input.name.trim() || undefined,
    // Never send platformRole from staff UI (server would 403 anyway)
    platformRole: input.canAssignPlatformRole ? input.platformRole || null : null,
    orgId: orgId || undefined,
    orgRole: orgId ? input.orgRole : undefined,
  })
  if (parsed.success) return parsed.data
  toast.error(m.error, {
    description: parsed.error.flatten().fieldErrors.email?.[0]
      ? m.errEmailInvalid
      : m.errValidation,
  })
  return null
}

export function AdminUsersCreateCard() {
  const { m } = useLocale()
  const qc = useQueryClient()
  const me = useMe()
  const canAssignPlatformRole = hasPlatformRole(me.data, 'super_admin')
  const [email, setEmail] = useState('')
  const [name, setName] = useState('')
  const [platformRole, setPlatformRole] = useState<PlatformRoleSelection>('')
  const [orgId, setOrgId] = useState('')
  const [orgRole, setOrgRole] = useState('member')
  const [sendEmail, setSendEmail] = useState(true)

  const orgs = useQuery({
    queryKey: ['orgs'],
    queryFn: () => apiFetch<OrgsResponse>('/api/orgs'),
  })
  const planeItems = [
    { value: null, label: m.adminUserPlaneClient },
    { value: 'staff', label: m.adminUserPlaneStaff },
    { value: 'super_admin', label: m.adminUserPlaneSuper },
  ]
  const orgItems = [
    { value: null, label: m.adminUserOrgNone },
    ...(orgs.data?.orgs ?? []).map((org) => ({
      value: org.id,
      label: `${org.name} (${org.slug})`,
    })),
  ]

  const create = useMutation({
    mutationFn: (input: CreateAdminUserValues) =>
      apiFetch('/api/admin/users', {
        method: 'POST',
        body: JSON.stringify({
          email: input.email,
          name: input.name,
          platformRole: input.platformRole ?? null,
          memberships: input.orgId ? [{ orgId: input.orgId, role: input.orgRole }] : undefined,
          sendEmail,
        }),
      }),
    onSuccess: async () => {
      toast.success(m.adminUserCreated)
      setEmail('')
      setName('')
      setPlatformRole('')
      setOrgId('')
      await qc.invalidateQueries({ queryKey: ['admin-users'] })
    },
    onError: (e) => {
      toast.error(m.error, { description: apiErrorToMessage(e, m) })
    },
  })

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{m.adminUserCreateTitle}</CardTitle>
        <CardDescription>{m.adminUserCreateDesc}</CardDescription>
      </CardHeader>
      <CardContent>
        <form
          className="grid gap-3 sm:grid-cols-2"
          onSubmit={(e) => {
            e.preventDefault()
            const parsed = tryParseCreateAdminUser(
              { email, name, platformRole, orgId, orgRole, canAssignPlatformRole },
              m,
            )
            if (parsed) create.mutate(parsed)
          }}
        >
          <div className="space-y-1.5">
            <Label htmlFor="admin-user-email">{m.email}</Label>
            <Input
              id="admin-user-email"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
              autoComplete="off"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="admin-user-name">{m.adminUserName}</Label>
            <Input
              id="admin-user-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              autoComplete="off"
            />
          </div>
          {canAssignPlatformRole ? (
            <div className="space-y-1.5">
              <Label htmlFor="admin-user-plane">{m.adminUserPlane}</Label>
              <Select
                items={planeItems}
                value={platformRole || null}
                onValueChange={(value) =>
                  setPlatformRole(value && isPlatformRole(value) ? value : '')
                }
              >
                <SelectTrigger
                  id="admin-user-plane"
                  className="w-full"
                  aria-label={m.adminUserPlane}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    {planeItems.map((item) => (
                      <SelectItem key={item.value ?? 'client'} value={item.value}>
                        {item.label}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </div>
          ) : null}
          <div className="space-y-1.5">
            <Label htmlFor="admin-user-org">{m.adminUserOrg}</Label>
            <Select
              items={orgItems}
              value={orgId || null}
              onValueChange={(value) => setOrgId(value ?? '')}
            >
              <SelectTrigger id="admin-user-org" className="w-full" aria-label={m.adminUserOrg}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  {orgItems.map((item) => (
                    <SelectItem key={item.value ?? 'none'} value={item.value}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
          </div>
          {orgId ? (
            <div className="space-y-1.5">
              <Label htmlFor="admin-user-role">{m.inviteRole}</Label>
              <Select
                items={orgRoleItems}
                value={orgRole}
                onValueChange={(value) => {
                  if (value === 'member' || value === 'admin' || value === 'reader')
                    setOrgRole(value)
                }}
              >
                <SelectTrigger id="admin-user-role" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    {orgRoleItems.map((item) => (
                      <SelectItem key={item.value} value={item.value}>
                        {item.label}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </div>
          ) : null}
          <div className="flex items-center gap-2 sm:col-span-2">
            <input
              id="admin-user-send"
              type="checkbox"
              checked={sendEmail}
              onChange={(e) => setSendEmail(e.target.checked)}
              className="size-4 rounded border"
            />
            <Label htmlFor="admin-user-send">{m.adminUserSendEmail}</Label>
          </div>
          <div className="sm:col-span-2">
            <Button type="submit" disabled={create.isPending || !email.trim()}>
              {m.adminUserSubmit}
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  )
}
