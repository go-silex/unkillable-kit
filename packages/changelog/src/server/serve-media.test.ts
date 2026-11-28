import { AppError } from '@kit/core'
import { type KitR2Bucket, StorageClient } from '@kit/storage'
import { describe, expect, it, vi } from 'vitest'
import { defineChangelog } from '../catalog'
import { serveChangelogMedia } from './index'

const key = `${'a'.repeat(64)}.mp4`
const objectKey = `product/releases/${key}`
const etag = '"video,etag"'
const bytes = 'abcdefghij'
const catalog = defineChangelog({
  locales: ['en'],
  defaultLocale: 'en',
  releases: [
    {
      id: 'range-media',
      version: '1.0.0',
      date: '2026-01-01',
      title: { en: 'Media support' },
      items: [],
      media: [{ key, alt: { en: 'Example clip' } }],
    },
  ],
})

const headersFor = (length: number) => ({
  'Content-Type': 'video/mp4',
  'X-Content-Type-Options': 'nosniff',
  'Content-Disposition': 'inline',
  'Cache-Control': 'private, no-cache',
  ETag: etag,
  'Accept-Ranges': 'bytes',
  'Content-Length': String(length),
})

function fixture(bytes: string = 'abcdefghij') {
  const head = vi.fn<NonNullable<KitR2Bucket['head']>>(async (name) =>
    name === objectKey ? { key: name, size: bytes.length, httpEtag: etag } : null,
  )
  const get = vi.fn<KitR2Bucket['get']>(async (name, options) => {
    if (name !== objectKey) return null
    const range = options?.range
    const data = !range
      ? bytes
      : 'suffix' in range
        ? bytes.slice(-range.suffix)
        : bytes.slice(range.offset, range.offset + (range.length ?? bytes.length))
    return {
      key: name,
      body: new Blob([data]).stream(),
      httpMetadata: { contentType: 'text/html' },
      async text() {
        throw new Error('The server must stream the media, not read its text')
      },
    }
  })
  const bucket: KitR2Bucket = { head, get, put: vi.fn(), delete: vi.fn() }
  const storage = new StorageClient(bucket, 'product/releases')
  const serve = (init?: RequestInit, requestedKey = key) =>
    serveChangelogMedia({
      request: new Request('https://example.test/media', init),
      key: requestedKey,
      catalog,
      storage,
    })
  return { serve, head, get }
}

function expectHeaders(response: Response, expected: Record<string, string>) {
  for (const [name, value] of Object.entries(expected)) {
    expect(response.headers.get(name), name).toBe(value)
  }
}

describe('serveChangelogMedia', () => {
  it('rejects a valid-looking but unlisted key without looking in storage', async () => {
    const { serve, head, get } = fixture()
    await expect(serve(undefined, `${'b'.repeat(64)}.mp4`)).rejects.toEqual(AppError.notFound())
    expect(head).not.toHaveBeenCalled()
    expect(get).not.toHaveBeenCalled()
  })

  it('returns not found when metadata is absent, without opening the body', async () => {
    const { serve, head, get } = fixture()
    head.mockResolvedValueOnce(null)
    await expect(serve()).rejects.toEqual(AppError.notFound())
    expect(get).not.toHaveBeenCalled()
  })

  it('returns not found when the object disappears before the body read', async () => {
    const { serve, get } = fixture()
    get.mockResolvedValueOnce(null)
    await expect(serve()).rejects.toEqual(AppError.notFound())
  })

  it('fails with a storage contract error instead of guessing a size', async () => {
    const { serve, head, get } = fixture()
    head.mockResolvedValueOnce({ key: objectKey })
    await expect(serve()).rejects.toThrow('Changelog media storage must report the object size')
    expect(get).not.toHaveBeenCalled()
  })

  it('streams the whole object with safe headers, ignoring request and storage MIME', async () => {
    const { serve } = fixture()
    const response = await serve({ headers: { 'Content-Type': 'text/html', Accept: 'text/html' } })
    expect(response.status).toBe(200)
    expectHeaders(response, headersFor(10))
    expect(await response.text()).toBe(bytes)
  })

  it.each([etag, `"different", W/${etag}`, '*'])(
    'returns 304 for If-None-Match %s',
    async (validator) => {
      const { serve, get } = fixture()
      const response = await serve({ headers: { 'If-None-Match': validator, Range: 'bytes=100-' } })
      expect(response.status).toBe(304)
      expectHeaders(response, headersFor(10))
      expect(response.body).toBeNull()
      expect(get).not.toHaveBeenCalled()
    },
  )

  it('returns 304 instead of a partial GET for a matching validator', async () => {
    const { serve, get } = fixture()
    const response = await serve({ headers: { 'If-None-Match': etag, Range: 'bytes=2-4' } })
    expect(response.status).toBe(304)
    expect(response.headers.get('Content-Range')).toBeNull()
    expect(response.body).toBeNull()
    expect(get).not.toHaveBeenCalled()
  })

  it('streams the full GET for a non-matching validator', async () => {
    const { serve } = fixture()
    const response = await serve({ headers: { 'If-None-Match': '"different"' } })
    expect(response.status).toBe(200)
    expect(await response.text()).toBe(bytes)
  })

  it.each([undefined, 'bytes=2-4', 'bytes=10-'])(
    'ignores Range %s on HEAD without opening the body',
    async (range) => {
      const { serve, get } = fixture()
      const response = await serve({ method: 'HEAD', headers: range ? { Range: range } : {} })
      expect(response.status).toBe(200)
      expectHeaders(response, headersFor(10))
      expect(response.headers.get('Content-Range')).toBeNull()
      expect(response.body).toBeNull()
      expect(get).not.toHaveBeenCalled()
    },
  )

  it('honours If-None-Match on HEAD without opening the body', async () => {
    const { serve, get } = fixture()
    const response = await serve({
      method: 'HEAD',
      headers: { 'If-None-Match': etag, Range: 'bytes=2-4' },
    })
    expect(response.status).toBe(304)
    expectHeaders(response, headersFor(10))
    expect(response.headers.get('Content-Range')).toBeNull()
    expect(response.body).toBeNull()
    expect(get).not.toHaveBeenCalled()
  })

  it('streams an empty object but rejects ranges on it', async () => {
    const { serve } = fixture('')
    const full = await serve()
    expect(full.status).toBe(200)
    expectHeaders(full, headersFor(0))
    expect(await full.text()).toBe('')

    const partial = await serve({ headers: { Range: 'bytes=0-' } })
    expect(partial.status).toBe(416)
    expect(partial.headers.get('Content-Range')).toBe('bytes */0')
    expect(partial.body).toBeNull()
  })

  it.each([
    ['bytes=2-4', 'cde', 'bytes 2-4/10'],
    ['bytes=7-', 'hij', 'bytes 7-9/10'],
    ['bytes=-2', 'ij', 'bytes 8-9/10'],
    ['bytes=-9999999999999999999999', bytes, 'bytes 0-9/10'],
    ['bytes=9-9999999999999999999999', 'j', 'bytes 9-9/10'],
  ])('streams only the requested bytes for %s', async (range, data, contentRange) => {
    const { serve } = fixture()
    const response = await serve({ headers: { Range: range } })
    expect(response.status).toBe(206)
    expectHeaders(response, { ...headersFor(data.length), 'Content-Range': contentRange })
    expect(await response.text()).toBe(data)
  })

  it.each(['bytes=10-', 'bytes=-0', 'bytes=9999999999999999999999-'])(
    'returns 416 for %s',
    async (range) => {
      const { serve, get } = fixture()
      const response = await serve({ headers: { Range: range } })
      expect(response.status).toBe(416)
      expect(response.headers.get('Content-Range')).toBe('bytes */10')
      expect(response.body).toBeNull()
      expect(get).not.toHaveBeenCalled()
    },
  )

  it.each(['bytes=0-1,3-4', 'bytes=lo-hi', 'bytes=-', 'bytes=6-4', 'items=0-1'])(
    'ignores the invalid or unsupported range %s',
    async (range) => {
      const { serve } = fixture()
      const response = await serve({ headers: { Range: range } })
      expect(response.status).toBe(200)
      expect(response.headers.get('Content-Range')).toBeNull()
      expect(await response.text()).toBe(bytes)
    },
  )

  it.each(['"different"', `W/${etag}`, 'Wed, 21 Oct 2015 07:28:00 GMT'])(
    'ignores Range for an inapplicable If-Range: %s',
    async (validator) => {
      const { serve } = fixture()
      const response = await serve({ headers: { Range: 'bytes=2-4', 'If-Range': validator } })
      expect(response.status).toBe(200)
      expect(response.headers.get('Content-Range')).toBeNull()
      expect(await response.text()).toBe(bytes)
    },
  )

  it('applies the range for an exact strong If-Range match', async () => {
    const { serve } = fixture()
    const response = await serve({ headers: { Range: 'bytes=2-4', 'If-Range': etag } })
    expect(response.status).toBe(206)
    expect(await response.text()).toBe('cde')
  })
})
