/** In-memory KV with provider metadata and deterministic expiration precedence. */
export class MemoryKv {
  readonly data = new Map<string, { value: string; exp?: number; metadata?: unknown }>()

  private live(key: string) {
    const row = this.data.get(key)
    if (row?.exp !== undefined && Date.now() >= row.exp) {
      this.data.delete(key)
      return
    }
    return row
  }

  async get(key: string, opts?: { type?: string } | string) {
    const row = this.live(key)
    if (!row) return null
    return (typeof opts === 'string' ? opts : opts?.type) === 'json'
      ? (JSON.parse(row.value) as unknown)
      : row.value
  }

  async put(
    key: string,
    value: string,
    opts?: { expirationTtl?: number; expiration?: number; metadata?: unknown },
  ) {
    const exp =
      opts?.expiration !== undefined
        ? opts.expiration * 1000
        : opts?.expirationTtl !== undefined
          ? Date.now() + opts.expirationTtl * 1000
          : undefined
    this.data.set(key, { value, exp, metadata: opts?.metadata })
  }

  secondsLeft(key: string): number | undefined {
    const exp = this.live(key)?.exp
    return exp === undefined ? undefined : Math.round((exp - Date.now()) / 1000)
  }

  grantKeys(): string[] {
    return [...this.data.keys()].filter((key) => key.startsWith('grant:'))
  }
  consentKeys(): string[] {
    return [...this.data.keys()].filter((key) => key.startsWith('mcp_consent:'))
  }

  private keys(prefix: string): string[] {
    return [...this.data.keys()]
      .filter((key) => key.startsWith(prefix) && this.live(key) !== undefined)
      .sort()
  }

  async delete(key: string) {
    this.data.delete(key)
  }
  async list(opts?: { prefix?: string }) {
    return {
      keys: this.keys(opts?.prefix ?? '').map((name) => ({
        name,
        metadata: this.data.get(name)?.metadata,
      })),
      list_complete: true as const,
    }
  }
}
