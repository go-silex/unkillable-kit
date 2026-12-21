# `@kit/storage`

R2 helpers for Chemin A kit apps: safe keys, prefix-enforced client, light **PUT** presign.

## Object keys

There are **no** free `putObject` / `getObject` / `deleteObject` helpers. Product object I/O
goes through `StorageClient` so keys stay under constructor `basePrefix`.
`joinObjectKey` and `assertObjectKey` reject empty, `.` and `..` segments instead of
silently eliding them.

## Streaming downloads

`get(parts)` returns an object or `null` when it is absent. Pass its `body`
directly to `Response` to stream the bytes without buffering them with `text()`;
`text()` remains available when the caller actually needs text. The optional
`httpMetadata.contentType` can populate the response's content type.

For a partial download, pass `get(parts, { range: { offset, length } })`
(with `length` optional) or `get(parts, { range: { suffix } })`. Offsets and
lengths are in bytes. `head(parts)` returns the object's key and, when supplied
by the binding, its full `size` and quoted `httpEtag`; it returns `null` if
the object is absent. The app interprets HTTP range headers and sets the
response status and headers.

```ts
import { StorageClient, type KitR2Bucket } from '@kit/storage'

async function download(
  bucket: KitR2Bucket,
  parts: string[],
  authorize: (parts: string[]) => Promise<boolean>,
): Promise<Response> {
  const privateHeaders = { 'Cache-Control': 'private, no-store' }

  try {
    // The app authenticates the caller and authorizes this object before storage I/O.
    if (!(await authorize(parts))) {
      return new Response('Forbidden', { status: 403, headers: privateHeaders })
    }

    const object = await new StorageClient(bucket, 'demo').get(parts)
    if (!object) {
      return new Response('Not found', { status: 404, headers: privateHeaders })
    }

    const headers = new Headers(privateHeaders)
    headers.set('Content-Type', object.httpMetadata?.contentType ?? 'application/octet-stream')
    return new Response(object.body, { headers })
  } catch {
    return new Response('Download failed', { status: 500, headers: privateHeaders })
  }
}
```

The app owns authentication and authorization, including how `parts` are
selected; prefix enforcement is not an access-control policy. The status codes
above are examples: map authorization, missing objects, and storage errors to
the app's HTTP contract without exposing internal details. Choose private cache
headers and any download behavior (such as a safe `Content-Disposition`
filename) at the app boundary. Streaming errors after the response has started
cannot be converted into a different HTTP status.

## Presign (kit v1)

- **Preferred path:** `client.presign(signer, { parts })` — builds the key under
  `basePrefix`, asserts prefix, then signs. Returns `{ url, method, headers?, expiresAt, key }`.
- **Advanced:** `createPresignedUrl(signer, { key, prefix, … })` — key must equal
  `prefix` or sit under `${prefix}/`. This is same-call consistency, not a tenant
  boundary: pass `prefix` from app config, never from request input. Prefer `client.presign`.
- **PUT only** (A25 light helper — no video multipart).
- Package **never** holds R2 secrets — apps inject a `PresignSigner` (`createMockPresignSigner`
  for local and CI runs without a Cloudflare account; a real S3-compatible signer is App-supplied,
  the Kit ships none).
- Example app: `PRESIGN_MODE=mock` (default) · `s3` **fail-closed** until a real signer is wired.

```ts
import { createMockPresignSigner, StorageClient } from '@kit/storage'

const client = new StorageClient(bucket, 'demo')
const signer = createMockPresignSigner()

// Preferred: prefix-safe parts → key + sign
const { url, headers, expiresAt, key } = await client.presign(signer, {
  parts: ['user', 'upload-id', 'file.bin'],
  expiresIn: 300,
  contentType: 'application/octet-stream',
})

// Advanced (full key + required prefix):
// import { createPresignedUrl } from '@kit/storage'
// await createPresignedUrl(signer, { key, prefix: 'demo', method: 'PUT', expiresIn: 300 })
```

The authenticated presign-then-complete HTTP flow is composed in
`apps/example-api/src/routes/uploads.ts` and exercised by `apps/example-api/src/uploads.test.ts`.
