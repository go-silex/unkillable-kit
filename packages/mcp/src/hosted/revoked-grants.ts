import { GRANT_IDLE_TTL_SECONDS } from './host-policy'

const DAY_SECONDS = 24 * 60 * 60

/** The revocation record of the grant that a `grant:<user>:<grant>` or `token:<user>:<grant>:<token>` key belongs to. */
function recordOf(key: unknown): string | null {
  if (typeof key !== 'string') return null
  const [kind, user, grant] = key.split(':')
  return kind === 'grant' || kind === 'token' ? `revoked:${user}:${grant}` : null
}

/**
 * The provider's KV, where a deleted grant stays deleted: deleting it leaves a record, and while the
 * record exists the grant and its tokens read as missing. Remove once the provider does this itself.
 *
 * The record outlives the grant. It lasts at least the default lifetime, so a Product moving from
 * the default to a shorter `refreshTokenTTL` keeps its earlier revocations.
 *
 * `onFailure` hears of every failed list or delete, the steps of a revocation: the provider ignores
 * them when a new authorization replaces a grant.
 */
export function keepRevocations(
  kv: KVNamespace,
  refreshTokenTTL = 0,
  onFailure: (error: unknown) => void = () => {},
): KVNamespace {
  const expirationTtl = Math.max(refreshTokenTTL, GRANT_IDLE_TTL_SECONDS) + DAY_SECONDS
  const reader = kv as { get(key: unknown, options?: unknown): Promise<unknown> }
  async function reported<T>(step: () => Promise<T>): Promise<T> {
    try {
      return await step()
    } catch (error) {
      onFailure(error)
      throw error
    }
  }
  const overrides = {
    async get(key: unknown, options?: unknown) {
      const record = recordOf(key)
      if (!record) return reader.get(key, options)
      const [value, revoked] = await Promise.all([reader.get(key, options), reader.get(record)])
      return revoked === null ? value : null
    },
    delete(key: string) {
      return reported(async () => {
        // Record first: if this write fails, the revocation fails instead of reporting success.
        const record = key.startsWith('grant:') ? recordOf(key) : null
        if (record) await kv.put(record, '1', { expirationTtl })
        await kv.delete(key)
      })
    },
    list(options?: KVNamespaceListOptions) {
      return reported(() => kv.list(options))
    },
  }
  return new Proxy(kv, {
    get(target, name) {
      if (name === 'get' || name === 'delete' || name === 'list') return overrides[name]
      const value: unknown = Reflect.get(target, name)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}
