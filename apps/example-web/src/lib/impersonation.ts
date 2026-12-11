import type { ImpersonationInfo } from '@kit/api-client/me'
import type { QueryClient } from '@tanstack/react-query'
import { useSyncExternalStore } from 'react'
import {
  apiFetch,
  invalidatePrincipalGeneration,
  StalePrincipalError,
  setImpersonationFence,
  setPrincipalTransition,
} from './api'
import {
  fetchMe,
  type MeResponse,
  meQueryKey,
  principalIdentity,
  setFenceChangeHandler,
  setMeReadBarrier,
  setMeReadReceiptHandler,
} from './auth'

let queryClient: QueryClient | undefined
let revalidate: (() => Promise<unknown>) | undefined
let recovery: ImpersonationInfo | null = null
let recoveryRepresentation = false
let revision = 0
let meReadSequence = 0
const meReadReceipts = new WeakMap<
  MeResponse,
  { sequence: number; revision: number; signal?: AbortSignal }
>()
let refresh: Promise<void> | undefined
const listeners = new Set<() => void>()
let lifecycle: Promise<void> | undefined
let finishLifecycle: (() => void) | undefined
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
      }
    },
    () => recovery,
    () => null,
  )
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

function committedMeRead(
  client: QueryClient,
  me: MeResponse,
  readSequence: number,
  updateCount: number,
): boolean {
  // The coordinator can join an observer's read. Require its exact fetched value,
  // not a cached value returned when the query cancelled and reverted.
  const receipt = meReadReceipts.get(me)
  const cached = client.getQueryState<MeResponse>(meQueryKey)
  return Boolean(
    receipt &&
      receipt.sequence > readSequence &&
      receipt.revision === revision &&
      !receipt.signal?.aborted &&
      cached?.data &&
      cached.dataUpdateCount > updateCount &&
      principalIdentity(cached.data) === principalIdentity(me),
  )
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
    const readSequence = meReadSequence
    const fetched = await client.fetchQuery({
      queryKey: meQueryKey,
      queryFn: fetchMe,
      staleTime: 0,
    })
    if (started !== revision) return false
    if (!committedMeRead(client, fetched, readSequence, updateCount)) {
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
    if (started !== revision) return false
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

async function beforeMeRead(signal?: AbortSignal): Promise<() => void> {
  while (lifecycle) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
    const pending = lifecycle
    if (!signal) {
      await pending
    } else {
      // ES2022 does not include Promise.withResolvers; the abort listener must be removed on settlement.
      await new Promise<void>((resolve, reject) => {
        const abort = () => {
          signal.removeEventListener('abort', abort)
          reject(new DOMException('Aborted', 'AbortError'))
        }
        signal.addEventListener('abort', abort, { once: true })
        void pending.then(() => {
          signal.removeEventListener('abort', abort)
          resolve()
        })
      })
    }
  }
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
  const started = revision
  return () => {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
    if (lifecycle || started !== revision) throw new StalePrincipalError()
  }
}

export function configureImpersonation(
  client: QueryClient,
  invalidateRouter: () => Promise<unknown>,
): void {
  queryClient = client
  revalidate = invalidateRouter
  setMeReadBarrier(beforeMeRead)
  setMeReadReceiptHandler((me, signal) => {
    meReadReceipts.set(me, { sequence: ++meReadSequence, revision, signal })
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
