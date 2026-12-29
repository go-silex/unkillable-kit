import type { ModuleAccess } from '@kit/auth'
import { type UseQueryResult, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { apiFetch } from './api'
import type { CreateOrgRoleValues, InviteMemberValues } from './schemas'

export type Member = {
  id: string
  userId: string
  role: string
  createdAt?: string | number | Date
}

export type Invitation = {
  id: string
  email: string
  role: string
  status: string
  expiresAt: string | null
}

export type OrgRoleGrantInput = {
  orgId: string
  roleId: string
  moduleId: string
  access: ModuleAccess
}

export type PatchOrgRoleGrantHandlers = {
  onMutate?: (input: OrgRoleGrantInput) => void
  onSuccess?: (input: OrgRoleGrantInput) => void
  onError?: (error: unknown, input: OrgRoleGrantInput) => void
}

export function orgRoleGrantKey(roleId: string, moduleId: string): string {
  return `${roleId}:${moduleId}`
}

export function mergeOptimisticGrant(
  prev: Record<string, OrgRoleGrantInput>,
  input: OrgRoleGrantInput,
): Record<string, OrgRoleGrantInput> {
  return { ...prev, [orgRoleGrantKey(input.roleId, input.moduleId)]: input }
}

/** Drop overlay only when it still represents this mutation (not a newer one). */
export function clearOptimisticGrantIfCurrent(
  prev: Record<string, OrgRoleGrantInput>,
  input: OrgRoleGrantInput,
): Record<string, OrgRoleGrantInput> {
  const key = orgRoleGrantKey(input.roleId, input.moduleId)
  if (prev[key] !== input) return prev
  const next = { ...prev }
  delete next[key]
  return next
}

export type OrgRoleRow = {
  id: string
  key: string
  name: string
  isSystem: boolean
  grants: Array<{ moduleId: string; access: ModuleAccess }>
}

export type OrgMembersResponse = { members: Member[] }
export type OrgInvitationsResponse = { invitations: Invitation[] }
export type OrgRolesResponse = { roles: OrgRoleRow[] }

export type OrgRolesQuery = UseQueryResult<OrgRolesResponse>

function orgMembersQueryKey(orgId: string) {
  return ['org-members', orgId] as const
}

function orgInvitationsQueryKey(orgId: string) {
  return ['org-invitations', orgId] as const
}

function orgRolesQueryKey(orgId: string) {
  return ['org-roles', orgId] as const
}

export function useOrgMembers(orgId: string, enabled: boolean) {
  return useQuery({
    queryKey: orgMembersQueryKey(orgId),
    queryFn: () => apiFetch<OrgMembersResponse>(`/api/orgs/${orgId}/members`),
    enabled,
  })
}

export function useOrgInvitations(orgId: string, enabled: boolean) {
  return useQuery({
    queryKey: orgInvitationsQueryKey(orgId),
    queryFn: () => apiFetch<OrgInvitationsResponse>(`/api/orgs/${orgId}/invitations`),
    enabled,
  })
}

export function useOrgRoles(orgId: string, enabled: boolean) {
  return useQuery({
    queryKey: orgRolesQueryKey(orgId),
    queryFn: () => apiFetch<OrgRolesResponse>(`/api/orgs/${orgId}/roles`),
    enabled,
  })
}

type LocalMutationError = {
  onError?: (error: unknown) => void
}

export function useInviteMember(orgId: string, handlers?: LocalMutationError) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: InviteMemberValues) =>
      apiFetch(`/api/orgs/${orgId}/invitations`, {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: orgInvitationsQueryKey(orgId) })
    },
    ...(handlers?.onError ? { onError: handlers.onError } : {}),
  })
}

export function useCancelInvitation(orgId: string, handlers?: LocalMutationError) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (invitationId: string) =>
      apiFetch(`/api/orgs/${orgId}/invitations/${invitationId}`, { method: 'DELETE' }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: orgInvitationsQueryKey(orgId) })
    },
    ...(handlers?.onError ? { onError: handlers.onError } : {}),
  })
}

export function useCreateOrgRole(orgId: string, handlers?: LocalMutationError) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: CreateOrgRoleValues) =>
      apiFetch(`/api/orgs/${orgId}/roles`, {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: orgRolesQueryKey(orgId) })
    },
    ...(handlers?.onError ? { onError: handlers.onError } : {}),
  })
}

export function usePatchOrgRoleGrant(handlers?: PatchOrgRoleGrantHandlers) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: OrgRoleGrantInput) =>
      apiFetch(`/api/orgs/${input.orgId}/roles/${input.roleId}/grants/${input.moduleId}`, {
        method: 'PATCH',
        body: JSON.stringify({ access: input.access }),
      }),
    onMutate: (input) => {
      handlers?.onMutate?.(input)
    },
    onSuccess: async (_data, input) => {
      await qc.invalidateQueries({ queryKey: orgRolesQueryKey(input.orgId) })
      handlers?.onSuccess?.(input)
    },
    onError: (error, input) => {
      handlers?.onError?.(error, input)
    },
  })
}

export function useDeleteOrgRole(orgId: string, handlers?: LocalMutationError) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (roleId: string) =>
      apiFetch(`/api/orgs/${orgId}/roles/${roleId}`, { method: 'DELETE' }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: orgRolesQueryKey(orgId) })
    },
    ...(handlers?.onError ? { onError: handlers.onError } : {}),
  })
}
