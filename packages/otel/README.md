# `@kit/otel`

Multi-tenant OpenTelemetry (OTLP/HTTP JSON) ingestion, write-only organization ingest keys, D1 schema, and org-scoped telemetry query repositories ([ADR-0030](../../docs/kit/architecture/adr/0030-otel-otlp-ingestion.md)).

## Subpaths

- `@kit/otel`: types, `otlp_` ingest key helpers, OTLP/HTTP JSON parsers, and attribute sanitizers.
- `@kit/otel/schema`: `otelDrizzleSchema` matching opt-in catalog set `otel` (`0035_otel.sql`).
- `@kit/otel/repos`: organization-scoped D1 repositories for key lifecycle, org settings, atomic ingestion, cursor-paginated listing, summary aggregations, and bounded retention purge.
- `@kit/otel/hono`: `createOtelIngestApp` mountable Hono app (`POST /v1/logs`, `POST /v1/metrics`).

## Adoption

1. Sync the opt-in SQL schema set into your Product API:

```bash
bun --no-env-file --config=config/kit/bunfig.gates.toml --no-install \
  scripts/kit/kit-schema-sync.ts --app apps/<product>-api --modules core,audit,otel
```

2. Compose `otelDrizzleSchema` into your app Drizzle schema.
3. Mount `createOtelIngestApp` on your Worker (e.g. `app.route('/', createOtelIngestApp({ getDb: (c) => c.env.DB }))`).
4. Issue an `otlp_` ingest key via `createOtelIngestKey` and configure exporters with:
   - `OTEL_EXPORTER_OTLP_PROTOCOL=http/json`
   - `OTEL_EXPORTER_OTLP_ENDPOINT=https://<host>`
   - `OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer otlp_<secret>`

   Exporters may send `Content-Encoding: gzip`; protobuf and gRPC are not accepted.
5. Schedule retention: call `purgeExpiredTelemetry(db, { nowMs })` from a Cron trigger and repeat while the result has `hasMore: true`.

## Log event names

A log record's explicit `eventName` takes precedence, except for Rust `tracing` source locations
of the form `event <path>.rs:<line>`. The parser skips these default names and tries the
`event.name` and `name` record attributes in that order. Without a name, the record uses `log`
unless content capture is on and the body is a valid event name.

## Privacy

Organizations start with `captureContent: false`: prompts, responses, tool inputs, outputs and parameters, and shell commands are dropped before storage. Credential attributes are always dropped, and stored strings have bearer tokens and key assignments redacted. Histogram and summary points keep their sum and count only. See [ADR-0030](../../docs/kit/architecture/adr/0030-otel-otlp-ingestion.md) D3–D5 for the full contract.
