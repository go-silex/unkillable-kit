import { AppError } from '@kit/core'
import type { StorageClient } from '@kit/storage'
import type { ChangelogCatalog } from '../catalog'
import { parseMediaKey } from '../media'
import { parseByteRange } from './byte-range'

export type ServeChangelogMediaOptions = {
  request: Request
  key: string
  catalog: ChangelogCatalog
  /** The Product's storage client, already rooted at its changelog prefix. */
  storage: StorageClient
}

function matchesIfNoneMatch(value: string | null, etag: string | undefined): boolean {
  if (value === '*') return true
  if (!(value && etag)) return false
  const opaqueTag = etag.startsWith('W/') ? etag.slice(2) : etag
  // Commas are valid inside the quoted tag, so splitting on commas is not sufficient.
  for (const [, tag] of value.matchAll(/(?:^|,)\s*(?:W\/)?("[^"]*")\s*(?=,|$)/g)) {
    if (tag === opaqueTag) return true
  }
  return false
}

function rangeFor(headers: Headers, etag: string | undefined, size: number) {
  const ifRange = headers.get('If-Range')
  if (ifRange !== null && !(ifRange.startsWith('"') && ifRange === etag)) return null
  return parseByteRange(headers.get('Range'), size)
}

export async function serveChangelogMedia({
  request,
  key,
  catalog,
  storage,
}: ServeChangelogMediaOptions): Promise<Response> {
  if (!catalog.mediaKeys.has(key)) throw AppError.notFound()
  const media = parseMediaKey(key)
  if (!media) throw AppError.notFound()

  const parts = [key]
  const object = await storage.head(parts)
  if (!object) throw AppError.notFound()
  const { size, httpEtag } = object
  if (size === undefined || !Number.isSafeInteger(size) || size < 0) {
    throw new Error('Changelog media storage must report the object size')
  }

  const headers = new Headers({
    'Content-Type': media.type,
    'X-Content-Type-Options': 'nosniff',
    'Content-Disposition': 'inline',
    'Cache-Control': 'private, max-age=31536000, immutable',
    'Accept-Ranges': 'bytes',
    'Content-Length': String(size),
  })
  if (httpEtag) headers.set('ETag', httpEtag)
  if (matchesIfNoneMatch(request.headers.get('If-None-Match'), httpEtag)) {
    return new Response(null, { status: 304, headers })
  }

  const range = rangeFor(request.headers, httpEtag, size)
  if (range === 'unsatisfiable') {
    headers.set('Content-Range', `bytes */${size}`)
    headers.set('Content-Length', '0')
    return new Response(null, { status: 416, headers })
  }

  const status = range ? 206 : 200
  const length = range ? range.end - range.start + 1 : size
  if (range) {
    headers.set('Content-Range', `bytes ${range.start}-${range.end}/${size}`)
    headers.set('Content-Length', String(length))
  }
  if (request.method === 'HEAD') return new Response(null, { status, headers })

  const body = await storage.get(
    parts,
    range ? { range: { offset: range.start, length } } : undefined,
  )
  if (!body) throw AppError.notFound()
  return new Response(body.body, { status, headers })
}
