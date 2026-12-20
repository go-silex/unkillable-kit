import type { QueryClient } from '@tanstack/react-query'
import { StalePrincipalError } from './api'
import { type MeResponse, meQueryKey, principalIdentity } from './auth'

/** Tracks the exact identity reads admitted under the current lifecycle revision. */
export function createMeReadCoordinator(
  getRevision: () => number,
  getLifecycle: () => Promise<void> | undefined,
) {
  let sequence = 0
  const receipts = new WeakMap<
    MeResponse,
    { sequence: number; revision: number; signal?: AbortSignal }
  >()

  function record(me: MeResponse, signal?: AbortSignal): void {
    receipts.set(me, { sequence: ++sequence, revision: getRevision(), signal })
  }

  function committed(
    client: QueryClient,
    me: MeResponse,
    readSequence: number,
    updateCount: number,
  ): boolean {
    // A joined observer read must be the exact fetched value, not reverted cache data.
    const receipt = receipts.get(me)
    const cached = client.getQueryState<MeResponse>(meQueryKey)
    return Boolean(
      receipt &&
        receipt.sequence > readSequence &&
        receipt.revision === getRevision() &&
        !receipt.signal?.aborted &&
        cached?.data &&
        cached.dataUpdateCount > updateCount &&
        principalIdentity(cached.data) === principalIdentity(me),
    )
  }

  async function barrier(signal?: AbortSignal): Promise<() => void> {
    let pending = getLifecycle()
    while (pending !== undefined) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
      const current = pending
      if (!signal) {
        await current
      } else {
        // ES2022 does not include Promise.withResolvers.
        await new Promise<void>((resolve, reject) => {
          const abort = () => {
            signal.removeEventListener('abort', abort)
            reject(new DOMException('Aborted', 'AbortError'))
          }
          signal.addEventListener('abort', abort, { once: true })
          void current.then(() => {
            signal.removeEventListener('abort', abort)
            resolve()
          })
        })
      }
      pending = getLifecycle()
    }
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
    const started = getRevision()
    return () => {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
      if (getLifecycle() || started !== getRevision()) throw new StalePrincipalError()
    }
  }

  return { record, committed, barrier, checkpoint: () => sequence }
}
