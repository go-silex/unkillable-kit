# @kit/api-client

Isomorphic `fetch` helper: kit error envelope and cookie credentials. Exports: `@kit/api-client`, `@kit/api-client/me`. No React Query, route constants, generated OpenAPI types, or cookie parsing. The OpenAPI document stays the contract ([ADR-0014](../../docs/kit/architecture/adr/0014-openapi-from-hono-routes.md)); a typed client is a product or later-ADR decision.

## HTTP errors and migration

Every non-OK response rejects with `HttpError` (`status`). A kit envelope rejects with `ApiError` (`code`, `requestId`, `details`). A flat body with string `code` and `message` sets `HttpError.upstreamCode` and keeps the safe `HTTP <status>` message. `onUnauthorized` receives every 401; callback failures are swallowed so the original HTTP error still rejects. Network failures stay their original errors. Parse-on-read failures are `Error('Invalid API response', { cause })`. Do not infer a status from an arbitrary message.

Use `instanceof HttpError` for status-based behavior, `upstreamCode` for upstream codes, and `ApiError` for kit envelope fields. `apiErrorToMessage` may return other `Error` messages as-is: display an application fallback, not an untrusted network or parser error.

`trace` (for example `createBrowserTracer` from `@kit/observability/browser-trace`) drops a caller `traceparent`, sends `redirect: 'error'` when `redirect` was omitted (outside `no-cors`), and never lets a throwing tracer change the call. Without `trace`, calls are unchanged. See [request tracing](../otel/README.md).

## `/api/me`

`@kit/api-client/me` is the hand-written parse-on-read contract for `GET /api/me` and `POST /api/orgs`, shared so the SPA and the API cannot drift. It stays zod-only: the barrel needs DOM `RequestCredentials`, which a Worker-typed program does not have. API-key types on that subpath do not validate JSON at runtime. `organizationRepresentation` is an optional additive field; legacy `impersonation` stays reserved.
