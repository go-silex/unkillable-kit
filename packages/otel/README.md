# `@kit/otel`

Multi-tenant OTLP/HTTP ingestion (JSON and binary protobuf), write-only `otlp_` keys, and organization-scoped query repositories ([ADR-0030](../../docs/kit/architecture/adr/0030-otel-otlp-ingestion.md)). gRPC is not accepted.

## Subpaths

- `@kit/otel`: types, ingest-key helpers, parsers, attribute sanitizers.
- `@kit/otel/schema`: sets `otel`, `otel_traces` and `otel_metric_losses`.
- `@kit/otel/repos`: keys, settings, atomic ingest, listing, traces, purge.
- `@kit/otel/hono`: `createOtelIngestApp` (`POST /v1/logs`, `/v1/metrics`, and `/v1/traces` when opted in).

## Adoption

Sync `core,audit,otel` with `scripts/kit/kit-schema-sync.ts`, compose `otelDrizzleSchema`, and mount `createOtelIngestApp({ getDb })`. Exporters use `http/json` or `http/protobuf`, the host as endpoint, and `Authorization=Bearer otlp_<secret>`. Identity or gzip; the response matches the request format. Schedule `purgeExpiredTelemetry` and repeat while `hasMore`.

## Traces (opt-in)

Sync `otel_traces` and mount `{ traces: true }`, or `/v1/traces` is 404 and nothing reads `otel_spans`. Before that migration, a trace export answers 500 and writes nothing. Stored fields are ids, times, kind, status, service, release and environment when each is a technical token. Names, URLs, attributes, events and links are dropped. Send times as decimal strings. A quoted exponent is rejected with its span; a bare JSON number keeps only double precision. `getOtelTrace` returns at most 1,000 spans. Purge with `purgeExpiredTraces`.

A log record's well-formed non-zero OTLP trace and span ids are stored as `trace_id` and `span_id`. `listOtelEvents(db, { orgId, traceId })` finds them, including `kit.exception` records. A trace id is a lookup aid inside one Organization, never an authorization.

## Metric loss markers (opt-in)

With `otel_metric_losses` applied, points lost to the batch cap or a missing value leave a marker in the same transaction: at most 32, then one empty-scope marker for the rest. Schedule `purgeExpiredMetricLosses`. Writers that do not record losses keep `loss_tracked = 0`. Treat untracked receipts, and one bucket past exporter clock skew, as possibly lost.

## Record selection (opt-in)

`select.logs` and `select.metrics` see one frozen stored row, not the raw payload or the key. `false` excludes the row but it still takes a batch slot and counts in `partialSuccess`. A throw or a non-boolean is HTTP 500 and stores nothing; do not retry that response. Spans are never selected.

## Attribute truncation

`attributes_json` defaults to 16 KiB, of which resource attributes may use 2 KiB. On overflow the receiver keeps, in order: `deployment.environment.name`, `kit.fingerprint`, `kit.runtime`, then `trace_id` and `span_id`, then `"_truncated": true`, then the smallest remaining attributes. The trace link never displaces a query attribute, so a traced `kit.exception` stays visible to scheduled application alerts.

## Limits and privacy

An oversized body is 413. Malformed input is 400. Neither writes rows. Organizations start with `captureContent: false`: prompts, tool inputs and outputs, and shell commands are dropped. Credential attributes are always dropped. See ADR-0030 D3–D5.

## Workers Logs

Cloudflare Workers Logs are separate from this ingest. An `[env.<name>.observability]` block replaces the top-level block whole; nested fields are not merged. An environment that omits the block inherits it. Set `redact_query_string = true` wherever query strings must not be stored.

## Exception capture

Opt-in [`@kit/observability`](../observability/README.md#exception-capture) adds one `kit.exception` OTLP/HTTP JSON log per handled server exception or browser error. It does not replace structured logs or Workers Logs. Without configuration nothing is captured and no request leaves the Worker. Records carry service, version, environment, `error.type`, `kit.runtime`, `kit.fingerprint` and an optional server-approved `kit.location`. They never carry a message, stack, URL, header, body, or user, session or Organization id. The browser posts `{ errorType, location? }` to a session-guarded relay and never holds the ingest key. A relay `404` stops capture for the page; `429` pauses it.

## Request tracing

Opt-in traces from [`@kit/observability`](../observability/README.md#request-tracing) share one W3C trace id across a browser call, its handler, and explicit `trace.db` / `trace.fetch` calls. This package stores the spans only when [traces](#traces-opt-in) are enabled. The server ignores the sender's sampled flag and samples from an HMAC of the trace id. `trace.fetch` is not a `fetch` substitute: `redirect: 'manual'`, and `traceparent` only for origins in `propagateTo`. Spans hold no URL, SQL or payload. Nothing patches `fetch`.

## Scheduled application alerts

Nothing runs until `APPLICATION_ALERTS_CONFIG` is set. Apply the `application_alerts` schema set first. The example API calls `scheduledApplicationAlerts` from `@kit/production-alerts/application` on `*/5 * * * *`. The evaluator reads `kit.exception` tokens and bounded worker metrics for the configured targets. It never reads raw request logs.
