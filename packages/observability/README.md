# `@kit/observability`

Opt-in exception capture that exports `kit.exception` OTLP/HTTP JSON log records without
private content. Contract and configuration: [observability](../../docs/kit/observability.md#exception-capture).

## Subpaths

- `@kit/observability`: browser-safe core. `ERROR_TYPES` and `classifyError` (closed taxonomy,
  `instanceof` only), `isLocationId`, `exceptionFingerprint` and the relay's wire limits.
- `@kit/observability/browser`: `installBrowserCapture({ send })` listens for `error`,
  `unhandledrejection` and `pagehide` without calling `preventDefault`, and returns
  `{ report, flush, teardown }`. A second call for the same target returns the active handle.
  The App's `send` posts each batch to its relay route and returns the HTTP status; a `404`
  stops capture for the page and a `429` pauses it.
- `@kit/observability/server`: `createExceptionReporter(options)` returns `capture(error)` for
  handled server exceptions, `captureOpaque()` for a failure a library handled without exposing
  the exception, and `relayBrowserReports(request)` for the relay route. These promises never
  reject; pass the delivery to `waitUntil`. Invalid configuration, including an endpoint whose
  path does not end in `/v1/logs`, throws a `TypeError` whose message never contains the key.
- `@kit/observability/diagnose`: server-only, opt-in. `createIncidentDiagnoser(options)`
  returns `diagnose(group)`, an advisory hypothesis for one grouped `kit.exception` incident
  through `@kit/infer`, bounded in calls and tokens, with a location only from a server-owned,
  fingerprint-confirmed allowlist. `createIncidentDiagnoser(undefined)` is disabled. Contract:
  [incident diagnosis](../../docs/kit/observability.md#incident-diagnosis-opt-in).
- `@kit/observability/server-trace`: `createTracer(options)` returns async `startRequest(request)`,
  whose trace offers `db(run)`, `fetch(url, { method, headers, body, signal })` (an instrumented
  call sent with `redirect: 'manual'`, not a `fetch` substitute) and `end({ status })` (never
  rejects; pass it to `waitUntil`), plus `relayBrowserSpans(request)` for the span relay. `traceparent` is
  validated, sampling is decided by the server and propagation is limited to `propagateTo`
  origins. `capture(error, { trace })` links an exception to the recorded span.
- `@kit/observability/browser-trace`: `createBrowserTracer({ send, propagateTo })` returns
  `start(request)`, `flush` and `teardown`; pass it as the `@kit/api-client` `trace` option. It
  never wraps `fetch`.

Contract, cost controls and activation: [request tracing](../../docs/kit/observability.md#request-tracing).

## Composition

```ts
const reporter = createExceptionReporter({
  endpoint: 'https://telemetry.example.com/v1/logs',
  ingestKey: env.OBSERVABILITY_OTLP_KEY,
  environment: 'production',
  service: { serviceName: 'example-api', serviceVersion: versionTag },
  browser: { serviceName: 'example-web', serviceVersion: versionTag },
  browserLocations: ['web.route-error'],
  serverLocations: ['api.auth'],
})
```

Mount the relay only behind the browser session and origin guards; the reporter does not
authenticate. [`example-api`](../../apps/example-api/src/lib/observability.ts) and
[`example-web`](../../apps/example-web/src/lib/observability.ts) are the reference call sites.
The package has no runtime dependency on `@kit/otel`; any OTLP/HTTP JSON logs endpoint works.
Only the `diagnose` subpath imports `@kit/infer`; the browser and capture subpaths do not.
