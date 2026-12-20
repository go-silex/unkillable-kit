# `@kit/observability`

Opt-in exception capture and request tracing. Exports are OTLP/HTTP JSON. The package has no runtime dependency on `@kit/otel`; any logs endpoint works. Only the `diagnose` subpath imports `@kit/infer`.

## Subpaths

- `@kit/observability`: `classifyError` (`instanceof` only, closed taxonomy), fingerprint, relay wire limits.
- `@kit/observability/browser`: `installBrowserCapture({ send })`. A second call for the same target returns the active handle. `send` returns the HTTP status; `404` stops the page and `429` pauses it.
- `@kit/observability/server`: `capture`, `captureOpaque`, `relayBrowserReports`. These promises never reject; pass delivery to `waitUntil`. An endpoint whose path does not end in `/v1/logs` throws a `TypeError` that never contains the key.
- `@kit/observability/server-trace` and `@kit/observability/browser-trace`: [Request tracing](#request-tracing).
- `@kit/observability/diagnose`: `createIncidentDiagnoser(undefined)` is disabled.

## Exception capture

One `kit.exception` record per handled server exception or browser error, with `success=false`. This does not replace structured logs or Workers Logs. Resource attributes are `service.name` and `service.version`. Record attributes are `deployment.environment.name`, `error.type`, `kit.runtime` (`browser` or `server`), `kit.fingerprint` (32 hex over service, runtime, error type and location only) and optional `kit.location` (a server-approved code id, never a path). No message, stack, URL, query, header, body, or user, session or Organization id.

The browser never holds an ingest key. It posts `{ errorType, location? }` to a relay the App mounts behind the browser session and the origin guard. The reporter does not authenticate that route. The server rejects any other field, caps the body at 2,048 bytes and 10 reports, and sets service, version, environment, time and fingerprint itself. Per isolate: 60 server and 60 browser records per minute, at most 4 exports in flight, 3 s timeout. Unconfirmed exports and records rejected through `partialSuccess` log `exception_report_dropped` and are not reported again as exceptions.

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

Reference call sites: [`example-api`](../../apps/example-api/src/lib/observability.ts) and [`example-web`](../../apps/example-web/src/lib/observability.ts). Store: [`@kit/otel`](../otel/README.md).

## Request tracing

Nothing is patched, and `fetch` is never wrapped. Await `createTracer(options).startRequest(request)`, then wrap work in `trace.db(run)` and `trace.fetch(url, init)`. `end` never rejects; pass it to `waitUntil`. In the browser, pass `createBrowserTracer` as the `@kit/api-client` `trace` option. Other `fetch` calls are not traced and get no trace context.

An incoming `traceparent` must be strict version, length and lowercase hex with non-zero ids; anything else starts a fresh trace. The sender's sampled flag is ignored. The server samples from an HMAC of the trace id keyed by the ingest key, so a caller cannot force or avoid recording. Service, version, environment and span times come from server configuration and the server clock.

`trace.fetch` takes an absolute URL and `{ method, headers, body, signal }`, sends `redirect: 'manual'`, and sets `traceparent` only for an origin in `propagateTo`. It drops a caller's `traceparent`. Spans hold fixed names, kind, status, times, HTTP method and status, and `db.system.name`. Never a URL, route, query, SQL, header, payload or error message. The browser relay accepts only `{ traceId, spanId, method, status, durationMs, ageMs }` and never returns the ingest key. A relayed span is stamped on the server clock at arrival.

Example defaults: sample ratio `0.1`, 32 spans per trace, 600 server and 120 browser spans per minute per isolate, 64 KiB export cap, 3 s timeout, 4 in flight, 50 spans per page. A dropped batch calls `onDrop` and does not change the response. Invalid example-api trace config logs `trace_export_config_invalid` and traces nothing. Enable receiver traces first ([`@kit/otel`](../otel/README.md#traces-opt-in)). With tracing on, an example-web API call that is redirected fails instead of being followed.

## Incident diagnosis

`createIncidentDiagnoser` suggests a cause for one grouped `kit.exception` incident. It is server-only, advisory, and off unless the App constructs it. One `@kit/infer` call per diagnosis ([ADR-0029](../../docs/kit/architecture/adr/0029-inference-connector-ai-gateway.md)). A location is returned only from a server-owned allowlist confirmed against the fingerprint. The prompt has no message, stack, path, Organization id or caller instructions. Deliver notifications first; do not put diagnosis on that path. A malformed group returns `no-evidence` without a call.
