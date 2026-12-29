import type { ImpersonationInfo } from '@kit/api-client/me'
import type { QueryClient } from '@tanstack/react-query'
import { useSyncExternalStore } from 'react'
import {
  apiFetch,
  beginPrincipalTransition,
  invalidatePrincipalGeneration,
  isCurrentIdentityLoss,
  readPrincipalOwnership,
  setImpersonationFence,
  settlePrincipal,
} from './api'
import {
  fetchMe,
  isUnauthorized,
  type MeResponse,
  meQueryKey,
  setFenceChangeHandler,
  setMeReadBarrier,
  setMeReadReceiptHandler,
} from './auth'
import { createMeReadCoordinator } from './me-read-coordinator'
import { listenForPrincipalNotice, notifyPrincipalChange } from './principal-notice'

export type RepresentationStartResponse = { id: string }
export type ImpersonationResponse = { impersonation: ImpersonationInfo }

let queryClient: QueryClient | undefined
let revalidate: (() => Promise<unknown>) | undefined
let recovery: ImpersonationInfo | null = null
let recoveryRepresentation = false
let sessionExpired = false
let revision = 0
let refresh: Promise<void> | undefined
const listeners = new Set<() => void>()
let lifecycle: Promise<void> | undefined
const meReads = createMeReadCoordinator(
  () => revision,
  () => lifecycle,
)

function setRecovery(info: ImpersonationInfo | null, representation = false): void {
  if (recovery === info && recoveryRepresentation === representation) return
  recovery = info
  recoveryRepresentation = info !== null && representation
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) finishExpiredSession()
  }
}

export function useImpersonationRecovery(): ImpersonationInfo | null {
  return useSyncExternalStore(
    subscribe,
    () => recovery,
    () => null,
  )
}

export function useSessionExpired(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => sessionExpired,
    () => false,
  )
}

function setSessionExpired(expired: boolean): void {
  if (sessionExpired === expired) return
  sessionExpired = expired
  for (const listener of listeners) listener()
}

/** Release the fence after the authenticated shell has unmounted. */
export function finishExpiredSession(): void {
  if (sessionExpired && readPrincipalOwnership() === 'transition') settlePrincipal('anonymous')
}

export function isImpersonationRecoveryPending(): boolean {
  return recovery !== null
}

/** Call only after confirmed sign-out, when the previous session is gone. */
export function clearImpersonationRecovery(): void {
  setRecovery(null)
}

/** Handle all committed identity read errors, regardless of which observer read the identity. */
export function onIdentityReadError(client: QueryClient, error: unknown): void {
  if (client !== queryClient || !isCurrentIdentityLoss(error)) return
  meReads.discardUnconfirmed()
  // Keep business requests fenced until the shell has unmounted.
  beginPrincipalTransition(true)
  revision += 1
  invalidatePrincipalGeneration()
  client.removeQueries({
    predicate: (query) => query.queryKey[0] !== meQueryKey[0] || query.state.data !== undefined,
  })
  client.getMutationCache().clear()
  setSessionExpired(true)
  setRecovery(null)
  if (listeners.size === 0) finishExpiredSession()
}

async function resyncAttempt(
  client: QueryClient,
  invalidateRouter: () => Promise<unknown>,
): Promise<boolean> {
  const started = revision
  const previous = client.getQueryData<MeResponse>(meQueryKey)
  try {
    await client.cancelQueries({ queryKey: meQueryKey, exact: true })
    if (started !== revision) return false
    const updateCount = client.getQueryState(meQueryKey)?.dataUpdateCount ?? 0
    const readSequence = meReads.checkpoint()
    const fetched = await client.fetchQuery({
      queryKey: meQueryKey,
      queryFn: fetchMe,
      staleTime: 0,
    })
    if (started !== revision) return false
    if (!meReads.committed(client, fetched, readSequence, updateCount)) {
      throw new Error('Impersonation refresh did not complete a current network read')
    }
    if (meReads.confirmChanged(previous, fetched)) {
      client.removeQueries({ predicate: (query) => query.queryKey[0] !== meQueryKey[0] })
    }
    setRecovery(null)
    if (started === revision && !lifecycle) settlePrincipal('established')
    await invalidateRouter()
    return started === revision
  } catch (error) {
    if (isUnauthorized(error)) throw error
    if (started !== revision) return false
    // Before the router reload, which may itself wait for a held response.
    meReads.discardUnconfirmed()
    await invalidateRouter()
    if (started !== revision) return false
    throw error
  }
}

async function resync(): Promise<void> {
  if (!(queryClient && revalidate)) throw new Error('Impersonation is not configured')
  const client = queryClient
  const invalidateRouter = revalidate
  while (true) {
    if (lifecycle !== undefined) await lifecycle
    if (await resyncAttempt(client, invalidateRouter)) return
  }
}

/** Join the current refresh; never cancel another lifecycle refresh. */
export function refreshImpersonation(): Promise<void> {
  if (lifecycle !== undefined) return lifecycle.then(() => refreshImpersonation())
  if (!refresh) {
    refresh = resync().finally(() => {
      refresh = undefined
    })
  }
  return refresh
}

function refreshInBackground(): void {
  void refreshImpersonation().catch(() => {})
}

function refreshOnFocus(): void {
  const joined = refresh
  refreshInBackground()
  // A read already in flight may predate a change whose notice never arrived: read once more.
  if (joined) void joined.then(refreshInBackground, () => {})
}

function receiveNotice(): void {
  revision += 1
  if (readPrincipalOwnership() !== 'anonymous') {
    beginPrincipalTransition(true)
    if (!lifecycle) meReads.doubt(queryClient?.getQueryData<MeResponse>(meQueryKey))
    queryClient?.removeQueries({ predicate: (query) => query.queryKey[0] !== meQueryKey[0] })
  }
  // Start a post-notice identity read even on an anonymous tab, without retiring sign-in.
  void queryClient?.cancelQueries({ queryKey: meQueryKey, exact: true })
  refreshInBackground()
}

export function configureImpersonation(
  client: QueryClient,
  invalidateRouter: () => Promise<unknown>,
): void {
  queryClient = client
  revalidate = invalidateRouter
  settlePrincipal(client.getQueryData(meQueryKey) ? 'established' : 'anonymous')
  setMeReadBarrier(meReads.barrier)
  setMeReadReceiptHandler((me, signal) => {
    meReads.record(me, signal)
    setSessionExpired(false)
  })
  setFenceChangeHandler(() => {
    client.removeQueries({ predicate: (query) => query.queryKey[0] !== meQueryKey[0] })
    if (!refresh) void invalidateRouter()
  })
  listenForPrincipalNotice(receiveNotice)
  window.addEventListener('focus', refreshOnFocus)
}

export async function switchImpersonation(
  path: 'start' | 'stop',
  body: object,
  representation?: { organizationId: string; subject: { id: string; name: string } },
): Promise<void> {
  while (lifecycle !== undefined) await lifecycle
  // ES2022 does not include Promise.withResolvers.
  let finishLifecycle!: () => void
  lifecycle = new Promise<void>((resolve) => {
    finishLifecycle = resolve
  })
  revision += 1
  // Cancellation is initiated synchronously; a hung network response must not block Return.
  void queryClient?.cancelQueries({ queryKey: meQueryKey, exact: true })
  invalidatePrincipalGeneration()
  const previous = queryClient?.getQueryData<MeResponse>(meQueryKey)
  const isRepresentation =
    Boolean(representation || previous?.organizationRepresentation?.session) ||
    (recovery !== null && recoveryRepresentation)
  beginPrincipalTransition(isRepresentation)
  let started: ImpersonationInfo | undefined
  try {
    if (representation && path === 'start') {
      const result = await apiFetch<RepresentationStartResponse>(
        '/api/organization-representation/start',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
        'session-lifecycle',
      )
      const actor = queryClient?.getQueryData<MeResponse>(meQueryKey)
      started = {
        id: result.id,
        organizationId: representation.organizationId,
        mode: 'read',
        actor: { id: actor?.subject ?? '', name: actor?.name, email: actor?.email },
        subject: representation.subject,
        startedAt: Date.now(),
        active: true,
      }
    } else {
      const result = await apiFetch<ImpersonationResponse>(
        `/api/impersonation/${path}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
        'session-lifecycle',
      )
      started = result.impersonation
    }
  } catch (error) {
    // A notice during POST defers generation invalidation until the POST settles.
    invalidatePrincipalGeneration()
    finishLifecycle()
    lifecycle = undefined
    notifyPrincipalChange()
    refreshInBackground()
    throw error
  }
  invalidatePrincipalGeneration()
  const current = queryClient?.getQueryData<MeResponse>(meQueryKey)
  const prior =
    recovery ?? current?.impersonation ?? current?.organizationRepresentation?.session ?? null
  setRecovery(path === 'start' ? (started ?? null) : prior, isRepresentation)
  setImpersonationFence(path === 'start' ? (started?.id ?? null) : null)
  revision += 1
  queryClient?.removeQueries({ predicate: (query) => query.queryKey[0] !== meQueryKey[0] })
  finishLifecycle()
  lifecycle = undefined
  notifyPrincipalChange()
  // The POST succeeded. A refresh failure leaves recovery visible, not a false POST error.
  await refreshImpersonation().catch(() => {})
}
