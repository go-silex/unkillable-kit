import type { ImpersonationInfo } from '@kit/api-client/me'
import type { QueryClient } from '@tanstack/react-query'
import { useSyncExternalStore } from 'react'
import {
  apiFetch,
  invalidatePrincipalGeneration,
  setImpersonationFence,
  setPrincipalTransition,
} from './api'
import {
  dropPrincipalCache,
  fetchMe,
  isUnauthorized,
  type MeResponse,
  meQueryKey,
  setFenceChangeHandler,
  setMeReadBarrier,
  setMeReadReceiptHandler,
} from './auth'
import { createMeReadCoordinator } from './me-read-coordinator'

let queryClient: QueryClient | undefined
let revalidate: (() => Promise<unknown>) | undefined
let recovery: ImpersonationInfo | null = null
let recoveryRepresentation = false
let sessionExpired = false
let revision = 0
let refresh: Promise<void> | undefined
const listeners = new Set<() => void>()
let lifecycle: Promise<void> | undefined
let finishLifecycle: (() => void) | undefined
const meReads = createMeReadCoordinator(
  () => revision,
  () => lifecycle,
)
const channel =
  typeof BroadcastChannel === 'undefined' ? undefined : new BroadcastChannel('kit.impersonation')
const noticeKey = 'kit.impersonation.notice'

function setRecovery(info: ImpersonationInfo | null, representation = false): void {
  if (recovery === info && recoveryRepresentation === representation) return
  recovery = info
  recoveryRepresentation = info !== null && representation
  for (const listener of listeners) listener()
}

export function useImpersonationRecovery(): ImpersonationInfo | null {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
        if (sessionExpired && listeners.size === 0) finishExpiredSession()
      }
    },
    () => recovery,
    () => null,
  )
}

export function useSessionExpired(): boolean {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
        if (sessionExpired && listeners.size === 0) finishExpiredSession()
      }
    },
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
  if (sessionExpired && queryClient) dropPrincipalCache(queryClient)
}

export function isImpersonationRecoveryPending(): boolean {
  return recovery !== null
}

/** Call only after confirmed sign-out, when the previous session is gone. */
export function clearImpersonationRecovery(): void {
  setRecovery(null)
}

function notifyTabs(): void {
  channel?.postMessage('changed')
  try {
    localStorage.setItem(noticeKey, `${Date.now()}-${Math.random()}`)
  } catch {
    // BroadcastChannel and focus refresh remain available when storage is disabled.
  }
}

function markSessionExpired(client: QueryClient): void {
  // Keep business requests fenced until the shell has unmounted.
  revision += 1
  invalidatePrincipalGeneration()
  setImpersonationFence(null)
  setSessionExpired(true)
  setRecovery(null)
  client.clear()
  if (listeners.size === 0) finishExpiredSession()
}

async function settleRefreshFailure(
  client: QueryClient,
  invalidateRouter: () => Promise<unknown>,
  started: number,
  expired: boolean,
  error: unknown,
): Promise<false> {
  if (started !== revision) return false
  if (expired) markSessionExpired(client)
  await invalidateRouter()
  if (!expired && started !== revision) return false
  throw error
}

async function resyncAttempt(
  client: QueryClient,
  invalidateRouter: () => Promise<unknown>,
): Promise<boolean> {
  const started = revision
  const previous = client.getQueryData<MeResponse>(meQueryKey)
  let identityReadCompleted = false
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
    identityReadCompleted = true
    if (!meReads.committed(client, fetched, readSequence, updateCount)) {
      throw new Error('Impersonation refresh did not complete a current network read')
    }
    if (previous && previous.subject !== fetched.subject) {
      invalidatePrincipalGeneration()
      client.removeQueries({ predicate: (query) => query.queryKey[0] !== meQueryKey[0] })
    }
    setRecovery(null)
    if (started === revision && !lifecycle) setPrincipalTransition(false)
    await invalidateRouter()
    return started === revision
  } catch (error) {
    const expired = !identityReadCompleted && isUnauthorized(error)
    return settleRefreshFailure(client, invalidateRouter, started, expired, error)
  }
}

async function resync(): Promise<void> {
  if (!(queryClient && revalidate)) throw new Error('Impersonation is not configured')
  const client = queryClient
  const invalidateRouter = revalidate
  while (true) {
    if (lifecycle) await lifecycle
    if (await resyncAttempt(client, invalidateRouter)) return
  }
}

/** Join the current refresh; never cancel another lifecycle refresh. */
export function refreshImpersonation(): Promise<void> {
  if (lifecycle) return lifecycle.then(() => refreshImpersonation())
  if (!refresh) {
    refresh = resync().finally(() => {
      refresh = undefined
    })
  }
  return refresh
}

function receiveNotice(): void {
  setPrincipalTransition(true)
  revision += 1
  if (!lifecycle) invalidatePrincipalGeneration()
  queryClient?.removeQueries({ predicate: (query) => query.queryKey[0] !== meQueryKey[0] })
  // Abort the old /me before it can apply its fence or populate the cache.
  void queryClient?.cancelQueries({ queryKey: meQueryKey, exact: true })
  void refreshImpersonation().catch(() => {})
}

export function configureImpersonation(
  client: QueryClient,
  invalidateRouter: () => Promise<unknown>,
): void {
  queryClient = client
  revalidate = invalidateRouter
  setMeReadBarrier(meReads.barrier)
  setMeReadReceiptHandler((me, signal) => {
    meReads.record(me, signal)
    setSessionExpired(false)
  })
  setFenceChangeHandler(() => {
    client.removeQueries({ predicate: (query) => query.queryKey[0] !== meQueryKey[0] })
    if (!refresh) void invalidateRouter()
  })
  if (channel) channel.onmessage = receiveNotice
  window.addEventListener('storage', (event) => {
    if (event.key === noticeKey && !channel) receiveNotice()
  })
  window.addEventListener('focus', () => {
    void refreshImpersonation().catch(() => {})
  })
}

export async function switchImpersonation(
  path: 'start' | 'stop',
  body: object,
  representation?: { organizationId: string; subject: { id: string; name: string } },
): Promise<void> {
  while (lifecycle) await lifecycle
  // ES2022 does not include Promise.withResolvers.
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
  if (isRepresentation) setPrincipalTransition(true)
  let started: ImpersonationInfo | undefined
  try {
    if (representation && path === 'start') {
      const result = await apiFetch<{ id: string }>(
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
      const result = await apiFetch<{ impersonation: ImpersonationInfo }>(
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
    finishLifecycle?.()
    lifecycle = undefined
    finishLifecycle = undefined
    notifyTabs()
    void refreshImpersonation().catch(() => {})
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
  finishLifecycle?.()
  lifecycle = undefined
  finishLifecycle = undefined
  notifyTabs()
  // The POST succeeded. A refresh failure leaves recovery visible, not a false POST error.
  await refreshImpersonation().catch(() => {})
}
