# `@kit/otel`

Multi-tenant OpenTelemetry (OTLP/HTTP JSON) ingestion, write-only organization ingest keys, D1 schema, and org-scoped telemetry query repositories ([ADR-0030](../../docs/kit/architecture/adr/0030-otel-otlp-ingestion.md)).

## Subpaths

- `@kit/otel`: types, `otlp_` ingest key helpers, OTLP/HTTP JSON parsers, and attribute sanitizers.
- `@kit/otel/schema`: `otelDrizzleSchema` matching opt-in catalog set `otel` (`0035_otel.sql`).
- `@kit/otel/repos`: organization-scoped D1 repositories for key lifecycle, org settings, chunked ingestion, cursor-paginated listing, summary aggregations, and retention purge.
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
