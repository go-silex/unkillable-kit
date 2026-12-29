import { type MeResponse, meResponseSchema, type PlatformRole, parseMe } from '@kit/api-client/me'
import type { ListPage } from '@kit/types'
import { type Query, type QueryClient, useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useSyncExternalStore } from 'react'
import {
  apiFetch,
  HttpError,
  invalidatePrincipalGeneration,
  readPrincipalOwnership,
  recordIdentityLoss,
  setImpersonationFence,
  settlePrincipal,
} from './api'
import { healthQueryKey } from './health'
import { safeInviteReturnPath, safeMcpOAuthResumePath } from './safe-return-path'

export {
  type MeOrg,
  type MeResponse,
  meOrgSchema,
  meResponseSchema,
  type PlatformRole,
} from '@kit/api-client/me'

/** Sole /api/me network reader. Optimistic me-cache patches go through writeMeCache. */
let onFenceChange: (() => void) | undefined
let onMeRead: ((me: MeResponse, signal?: AbortSignal) => void) | undefined

export function setMeReadReceiptHandler(
  handler: (me: MeResponse, signal?: AbortSignal) => void,
): void {
  onMeRead = handler
}
let beforeMeRead: (signal?: AbortSignal) => Promise<() => void> = async (signal) => () => {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
}

export function setMeReadBarrier(barrier: (signal?: AbortSignal) => Promise<() => void>): void {
  beforeMeRead = barrier
}

export function setFenceChangeHandler(handler: () => void): void {
  onFenceChange = handler
}

export async function fetchMe(context?: { signal: AbortSignal }): Promise<MeResponse> {
  const signal = context?.signal
  const assertCurrent = await beforeMeRead(signal)
  assertCurrent()
  const owner = readPrincipalOwnership()
  try {
    const me = await apiFetch<MeResponse>(
      '/api/me',
      { parse: parseMe, signal },
      'session-lifecycle',
    )
    assertCurrent()
    if (
      setImpersonationFence(
        me.impersonation?.id ?? me.organizationRepresentation?.session?.id ?? null,
      )
    )
      onFenceChange?.()
    if (readPrincipalOwnership() === 'anonymous') settlePrincipal('established')
    onMeRead?.(me, signal)
    return me
  } catch (error) {
    if (error instanceof HttpError && error.status === 401) {
      assertCurrent()
      if (owner !== 'anonymous') recordIdentityLoss(error)
    }
    throw error
  }
}

export type RepresentationJournalPage = ListPage<{ actorName: string; startedAt: number }> & {
  requestId: string
}

export function fetchRepresentationJournal(signal: AbortSignal, cursor: string | null) {
  const params = new URLSearchParams({ limit: '20' })
  if (cursor) params.set('cursor', cursor)
  return apiFetch<RepresentationJournalPage>(`/api/me/representation-journal?${params}`, { signal })
}

export const meQueryKey = ['me'] as const

export function principalIdentity(me: MeResponse): string {
  return JSON.stringify([
    me.subject,
    me.impersonation?.id,
    me.organizationRepresentation?.session?.id,
  ])
}

/**
 * Sole me-cache writer besides fetchMe. Re-parses the full MeResponse so
 * ensureQueryData cannot serve an unvalidated optimistic patch to route gates.
 */
export function writeMeCache(
  queryClient: QueryClient,
  updater: (prev: MeResponse) => unknown,
): void {
  queryClient.setQueryData<MeResponse>(meQueryKey, (prev) => {
    if (!prev) return prev
    return parseMe(updater(prev))
  })
}

export async function ensureMe(queryClient: QueryClient): Promise<MeResponse> {
  const data = await queryClient.ensureQueryData({
    queryKey: meQueryKey,
    queryFn: fetchMe,
  })
  const parsed = meResponseSchema.safeParse(data)
  if (parsed.success) return parsed.data
  queryClient.removeQueries({ queryKey: meQueryKey })
  return queryClient.fetchQuery({
    queryKey: meQueryKey,
    queryFn: fetchMe,
  })
}

export function useMe(opts?: { enabled?: boolean }) {
  return useQuery({
    queryKey: meQueryKey,
    queryFn: fetchMe,
    retry: false,
    enabled: opts?.enabled ?? true,
    select: parseMe,
  })
}

/** Drop all cached queries on explicit sign-in, sign-up or sign-out. */
export function dropPrincipalCache(qc: QueryClient): void {
  const session = sessionChecks.get(qc)
  if (session) {
    session.triggerHash = undefined
    session.identity = undefined
    session.checkedHashes.clear()
    setSessionPhase(session, 'idle')
  }
  if (!setImpersonationFence(null)) invalidatePrincipalGeneration()
  settlePrincipal('anonymous')
  qc.clear()
}

type SessionPhase = 'idle' | 'unmounting' | 'checking'
type SessionQuery = Pick<Query, 'queryKey' | 'queryHash'>
type SessionCheck = {
  phase: SessionPhase
  listeners: Set<() => void>
  identity?: string
  triggerHash?: string
  checkedHashes: Set<string>
}
const sessionChecks = new WeakMap<QueryClient, SessionCheck>()

function setSessionPhase(session: SessionCheck, phase: SessionPhase): void {
  if (session.phase === phase) return
  const boundaryChanged = session.phase === 'unmounting' || phase === 'unmounting'
  session.phase = phase
  if (boundaryChanged) for (const listener of session.listeners) listener()
}

function isProtectedQuery(key: readonly unknown[]): boolean {
  return key[0] !== meQueryKey[0] && key[0] !== healthQueryKey[0]
}

export function useSessionRecheckBoundary(): boolean {
  const qc = useQueryClient()
  const subscribe = useCallback(
    (listener: () => void) => {
      let session = sessionChecks.get(qc)
      if (!session) {
        session = { phase: 'idle', listeners: new Set(), checkedHashes: new Set() }
        sessionChecks.set(qc, session)
      }
      session.listeners.add(listener)
      return () => {
        session.listeners.delete(listener)
      }
    },
    [qc],
  )
  const unmounting = useSyncExternalStore(
    subscribe,
    () => sessionChecks.get(qc)?.phase === 'unmounting',
    () => false,
  )
  useEffect(() => {
    const session = sessionChecks.get(qc)
    if (!unmounting || session?.phase !== 'unmounting') return
    // This effect runs after the shell was removed, so its observers cannot recreate queries.
    qc.removeQueries({ predicate: (query) => isProtectedQuery(query.queryKey) })
    qc.getMutationCache().clear()
    void qc.resetQueries({ queryKey: meQueryKey, exact: true })
    setSessionPhase(session, 'checking')
  }, [qc, unmounting])
  return unmounting
}

export function onSessionQuerySuccess(qc: QueryClient, query: SessionQuery): void {
  const session = sessionChecks.get(qc)
  if (!session) return
  if (query.queryKey[0] !== meQueryKey[0]) {
    session.checkedHashes.delete(query.queryHash)
    return
  }

  const principal = qc.getQueryData<MeResponse>(meQueryKey)
  if (!principal) return
  const identity = principalIdentity(principal)
  if (session.identity !== identity) {
    session.identity = identity
    session.checkedHashes.clear()
  }
  if (session.phase === 'checking') {
    // Hashes survive a fence change evicting and recreating the query objects.
    if (session.triggerHash !== undefined) session.checkedHashes.add(session.triggerHash)
    session.triggerHash = undefined
    setSessionPhase(session, 'idle')
  }
}

export function onSessionUnauthorized(
  qc: QueryClient,
  error: unknown,
  source?: SessionQuery,
): void {
  if (isUnauthorized(error)) recheckPrincipal(qc, source)
}

/** Unmount the current shell before discarding and rechecking its principal. */
export function recheckPrincipal(qc: QueryClient, source?: SessionQuery): void {
  const session = sessionChecks.get(qc)
  if (session && session.phase !== 'idle') return
  if (source && !isProtectedQuery(source.queryKey)) return
  if (source && session?.checkedHashes.has(source.queryHash)) return
  if (!setImpersonationFence(null)) invalidatePrincipalGeneration()
  // Route loaders must not use the previous principal while React commits the boundary.
  qc.getQueryCache().find({ queryKey: meQueryKey, exact: true })?.reset()
  if (session?.listeners.size) {
    session.triggerHash = source?.queryHash
    setSessionPhase(session, 'unmounting')
  } else {
    // No shell is mounted to commit an unmount boundary.
    qc.removeQueries({ type: 'inactive', predicate: (query) => isProtectedQuery(query.queryKey) })
    qc.getMutationCache().clear()
  }
}

/**
 * BA sign-out then clear client cache.
 * Fail-closed: throws if server revoke fails — callers must not navigate as if signed out.
 * Shared by app-shell + settings (SH3 / anti parallel-path drift).
 */
export async function signOutAndClearSession(qc: QueryClient): Promise<void> {
  await apiFetch('/api/auth/sign-out', { method: 'POST', body: '{}' }, 'session-lifecycle')
  dropPrincipalCache(qc)
}

export function isUnauthorized(err: unknown): boolean {
  return err instanceof HttpError && err.status === 401
}

export function hasPlatformRole(me: MeResponse | undefined, ...roles: PlatformRole[]): boolean {
  if (!me?.platformRole) return false
  if (roles.length === 0) return true
  return roles.includes(me.platformRole)
}

/** True when user has staff or super_admin platform role. */
export function isPlatformActor(me: MeResponse | undefined): boolean {
  return hasPlatformRole(me, 'staff', 'super_admin')
}

/** Client-only: no platform role (may still have org memberships). */
export function isClientOnly(me: MeResponse | undefined): boolean {
  return Boolean(me) && !isPlatformActor(me)
}

/** Default post-login home: BO for platform actors, client app otherwise. */
export function defaultHomePath(me: MeResponse | undefined): '/admin' | '/app' {
  return isPlatformActor(me) ? '/admin' : '/app'
}

/** Post sign-in / sign-up navigation: allowlisted invite or MCP OAuth resume, else default home. */
export function postAuthTarget(me: MeResponse, next: string | undefined): string {
  return safeInviteReturnPath(next) ?? safeMcpOAuthResumePath(next) ?? defaultHomePath(me)
}

/** FE convenience — server still enforces manage_members. */
export function canManageMembers(me: MeResponse | undefined, orgId: string): boolean {
  const org = me?.orgs?.find((o) => o.id === orgId)
  if (!org) return false
  return org.role === 'owner' || org.role === 'admin'
}
