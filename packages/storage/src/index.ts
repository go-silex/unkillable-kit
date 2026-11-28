/** Minimal R2 surface used by kit helpers (avoids workers-types DOM conflicts in packages). */
export type KitR2Body = string | ArrayBuffer | ArrayBufferView

export type KitR2Range = { offset: number; length?: number } | { suffix: number }

type KitR2ObjectMetadata = { key: string; size?: number; httpEtag?: string }

export type KitR2Bucket = {
  put(
    key: string,
    value: KitR2Body,
    options?: { httpMetadata?: { contentType?: string } },
  ): Promise<unknown>
  get(key: string, options?: { range?: KitR2Range }): Promise<KitR2ObjectBody | null>
  delete(key: string): Promise<void>
  head?(key: string): Promise<KitR2ObjectMetadata | null>
  list?(opts?: { prefix?: string; limit?: number }): Promise<{
    objects: { key: string }[]
  }>
}

export type KitR2ObjectBody = KitR2ObjectMetadata & {
  body: ReadableStream
  httpMetadata?: { contentType?: string }
  text(): Promise<string>
}

export class StorageError extends Error {
  readonly code: 'PATH_TRAVERSAL' | 'OUTSIDE_PREFIX' | 'IO'
  constructor(code: StorageError['code'], message: string) {
    super(message)
    this.name = 'StorageError'
    this.code = code
  }
}

/** Append path segments. Empty / `.` / `..` fail closed (no silent elision). */
function pushPathSegments(target: string[], part: string): void {
  for (const seg of part.split('/')) {
    if (!seg || seg === '.') {
      throw new StorageError('PATH_TRAVERSAL', 'empty or current-dir segment rejected')
    }
    if (seg === '..') {
      throw new StorageError('PATH_TRAVERSAL', 'path traversal rejected')
    }
    target.push(seg)
  }
}

/**
 * Trim leading/trailing slashes, then walk via {@link joinObjectKey}.
 * Used by {@link StorageClient} and prefix-required {@link createPresignedUrl}.
 */
function normalizePrefix(prefix: string): string {
  const trimmed = prefix.replace(/^\/+|\/+$/g, '')
  if (!trimmed) {
    throw new StorageError('PATH_TRAVERSAL', 'invalid base prefix')
  }
  return joinObjectKey(trimmed)
}

function assertKeyUnderPrefix(root: string, key: string): void {
  if (key !== root && !key.startsWith(`${root}/`)) {
    throw new StorageError('OUTSIDE_PREFIX', 'key outside prefix')
  }
}

/**
 * Join path segments under a product/demo prefix.
 * Rejects empty / `.` / `..` in **prefix and parts** (e.g. `demo/../x`, `demo/./x`).
 */
export function joinObjectKey(prefix: string, ...parts: string[]): string {
  const segments: string[] = []
  pushPathSegments(segments, prefix)
  for (const part of parts) {
    pushPathSegments(segments, part)
  }
  return segments.join('/')
}

/**
 * Reject empty keys and empty / `.` / `..` segments.
 * Product I/O: use {@link StorageClient} so keys stay under a base prefix.
 */
export function assertObjectKey(key: string): void {
  if (!key?.trim()) {
    throw new StorageError('PATH_TRAVERSAL', 'empty object key rejected')
  }
  pushPathSegments([], key)
}

/**
 * Prefix-enforced R2 client — every key is joined under `basePrefix`.
 * **Product path** for put/get/delete/head/list/presign (no free put/get/delete helpers).
 */
export class StorageClient {
  constructor(
    private readonly bucket: KitR2Bucket,
    basePrefix: string,
  ) {
    this.basePrefix = normalizePrefix(basePrefix)
  }

  private readonly basePrefix: string

  key(...parts: string[]): string {
    return joinObjectKey(this.basePrefix, ...parts)
  }

  private assertUnderPrefix(key: string): void {
    assertKeyUnderPrefix(this.basePrefix, key)
  }

  async put(
    parts: string[],
    body: KitR2Body,
    options?: { httpMetadata?: { contentType?: string } },
  ): Promise<string> {
    const key = this.key(...parts)
    this.assertUnderPrefix(key)
    await this.bucket.put(key, body, options)
    return key
  }

  async get(parts: string[], options?: { range?: KitR2Range }): Promise<KitR2ObjectBody | null> {
    const key = this.key(...parts)
    this.assertUnderPrefix(key)
    return options ? this.bucket.get(key, options) : this.bucket.get(key)
  }

  async delete(parts: string[]): Promise<void> {
    const key = this.key(...parts)
    this.assertUnderPrefix(key)
    await this.bucket.delete(key)
  }

  async head(parts: string[]): Promise<KitR2ObjectMetadata | null> {
    const key = this.key(...parts)
    this.assertUnderPrefix(key)
    if (typeof this.bucket.head === 'function') {
      return this.bucket.head(key)
    }
    const obj = await this.bucket.get(key)
    if (!obj) return null
    const { size, httpEtag } = obj
    return {
      key: obj.key,
      ...(size !== undefined ? { size } : {}),
      ...(httpEtag !== undefined ? { httpEtag } : {}),
    }
  }

  async list(opts?: { subPrefix?: string; limit?: number }): Promise<{ key: string }[]> {
    const prefix =
      opts && 'subPrefix' in opts && opts.subPrefix !== undefined
        ? this.key(...opts.subPrefix.split('/'))
        : this.basePrefix
    this.assertUnderPrefix(prefix)
    if (typeof this.bucket.list === 'function') {
      const res = await this.bucket.list({ prefix: `${prefix}/`, limit: opts?.limit })
      return res.objects.map((o) => ({ key: o.key }))
    }
    return []
  }

  /**
   * Preferred product presign path: join `parts` under `basePrefix`, assert prefix,
   * then sign via {@link createPresignedUrl}. Prefer this over free-form keys +
   * `createPresignedUrl` so signed URLs cannot escape the product prefix.
   */
  async presign(
    signer: PresignSigner,
    input: {
      parts: string[]
      method?: PresignMethod
      /** seconds — clamped to [60, 3600]; default 300 */
      expiresIn?: number
      contentType?: string
    },
  ): Promise<PresignResult & { key: string }> {
    const key = this.key(...input.parts)
    this.assertUnderPrefix(key)
    const result = await createPresignedUrl(signer, {
      key,
      prefix: this.basePrefix,
      method: input.method ?? 'PUT',
      expiresIn: input.expiresIn ?? 300,
      contentType: input.contentType,
    })
    return { ...result, key }
  }
}

// ── Light presign (A25 kit — PUT only; secrets never in package) ─────────────

export type PresignMethod = 'PUT'

export type PresignInput = {
  key: string
  /** Required product prefix — key must equal it or sit under `${prefix}/`. */
  prefix: string
  method: PresignMethod
  /** seconds — clamped to [60, 3600] */
  expiresIn: number
  contentType?: string
}

export type PresignResult = {
  url: string
  method: PresignMethod
  headers?: Record<string, string>
  expiresAt: number
}

export type PresignSigner = {
  sign(input: PresignInput): Promise<PresignResult>
}

function clampExpiresIn(seconds: number): number {
  if (!Number.isFinite(seconds)) return 300
  return Math.min(3600, Math.max(60, Math.floor(seconds)))
}

/**
 * Low-level presign: key must sit under `prefix`, then delegate to an
 * app-provided signer (S3 or mock). Package never holds R2 secrets.
 *
 * Prefer {@link StorageClient.presign} so the key is built under `basePrefix`.
 */
export async function createPresignedUrl(
  signer: PresignSigner,
  input: PresignInput,
): Promise<PresignResult> {
  const root = normalizePrefix(input.prefix)
  assertObjectKey(input.key)
  assertKeyUnderPrefix(root, input.key)
  if (input.method !== 'PUT') {
    throw new StorageError('IO', 'only PUT presign is supported in kit v1')
  }
  const expiresIn = clampExpiresIn(input.expiresIn)
  return signer.sign({
    key: input.key,
    prefix: root,
    method: 'PUT',
    expiresIn,
    contentType: input.contentType,
  })
}

/** Deterministic mock signer for local/CI — does not contact Cloudflare. */
export function createMockPresignSigner(opts?: {
  baseUrl?: string
  store?: Map<string, string>
}): PresignSigner {
  const baseUrl = opts?.baseUrl ?? 'https://presign.mock.local'
  const store = opts?.store
  return {
    async sign(input) {
      const expiresAt = Date.now() + input.expiresIn * 1000
      const url = `${baseUrl}/${encodeURIComponent(input.key)}?mock=1&exp=${expiresAt}`
      if (store) store.set(input.key, url)
      return {
        url,
        method: 'PUT',
        headers: input.contentType ? { 'Content-Type': input.contentType } : undefined,
        expiresAt,
      }
    },
  }
}
