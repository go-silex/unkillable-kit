# @kit/storage

R2 helpers: safe keys, a prefix-enforced client, and PUT presign. The package never holds R2 secrets.

There are no free `putObject`, `getObject` or `deleteObject` helpers. Product I/O goes through `StorageClient` so keys stay under the constructor `basePrefix`. `joinObjectKey` and `assertObjectKey` reject empty, `.` and `..` segments; they do not elide them. `createPresignedUrl` only checks that `key` sits under the caller-supplied `prefix` in that call. That is not a tenant boundary. Pass `prefix` from app config, not request input. Prefer `StorageClient.presign`. Presign is PUT only.

`get` returns the object or `null`. Stream `body` into `Response`; do not buffer with `text()` unless the caller needs text. Range and cache headers are the app's. Prefix enforcement is not an access-control policy: authenticate and authorize before storage I/O. A streaming error after the response has started cannot change the HTTP status.

`createMockPresignSigner` is for local and CI. A real signer is injected by the app; an unwired `s3` mode must fail closed.
