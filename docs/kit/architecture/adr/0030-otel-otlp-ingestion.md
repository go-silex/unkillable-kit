---
title: 'ADR-0030 — Multi-tenant OTLP/HTTP JSON ingestion and D1 query package (@kit/otel)'
status: accepted
normative: true
date: 2026-12-11
axial: false
related:
  - docs/kit/architecture/adr/0001-primary-axis-packages-compose-apps.md
  - docs/kit/architecture/adr/0008-kit-schema-identity-product-compose.md
  - docs/kit/architecture/adr/0010-list-page-cursor-envelope.md
  - docs/kit/architecture/adr/0012-kernel-persistence-request-context.md
  - docs/kit/architecture/adr/0026-request-authorization-kit-core.md
  - docs/kit/observability.md
  - 'go-silex/unkillable-kit#654'
summary: 'Multi-tenant OTLP/HTTP JSON ingestion, write-only ingest keys and D1 storage (@kit/otel)'
---

# ADR-0030 — Multi-tenant OTLP/HTTP JSON ingestion and D1 query package (`@kit/otel`)

## Context

Products built on the Kit need a Cloudflare-native way to ingest OpenTelemetry Protocol (OTLP)
logs and metrics emitted by CLI agents, coding assistants, and services without operating a
separate collector server or paying for an external observability SaaS.

In managed workstation deployments, every member of an Organization receives the same telemetry
exporter header (`Authorization: Bearer <token>`). Reusing a general-purpose user-bound `sk_`
API key for telemetry ingestion would expose REST or MCP authority to every workstation.

## Decision

### D1 — Package boundaries and subpath exports

`@kit/otel` is a Kit capability package with four subpath exports and zero product domain strings:

- `@kit/otel`: pure types, write-only ingest key helpers (`otlp_` prefix), OTLP/HTTP JSON parsers,
  and attribute privacy sanitizers.
- `@kit/otel/schema`: Drizzle SQLite table definitions (`otelDrizzleSchema`) matching the opt-in
  catalog module `otel`.
- `@kit/otel/repos`: Organization-scoped D1 repositories for ingest key lifecycle, org telemetry
  settings, chunked event/metric ingestion, ADR-0010 cursor-paginated listing, summary
  aggregations, and retention expiry purges.
- `@kit/otel/hono`: mountable Hono application (`createOtelIngestApp`) serving `POST /v1/logs`
  and `POST /v1/metrics`.

Product dashboards, organization administration routes, Cron triggers, and MCP read tools stay
product-owned in `apps/<product>-*`.

### D2 — Dedicated write-only organization ingest keys (`otlp_`)

OTLP ingestion authenticates with dedicated per-Organization keys stored in `otel_ingest_keys`:

- Plaintext keys use the `otlp_` prefix followed by 48 random hex characters and are returned once
  at creation time.
- Storage persists only the 12-character lookup prefix (`key_prefix`) and the lowercase SHA-256
  hex digest (`key_hash`), verified with constant-time comparison (`timingSafeEqualHex` from
  `@kit/auth`).
- Multiple active keys per Organization are permitted so administrators can rotate credentials
  with zero ingestion gap, and revoking a key takes effect immediately.
- Ingest keys carry no `@kit/auth` session, REST, or MCP authority, and `@kit/auth` `sk_` keys are
  explicitly refused on OTLP ingest routes. The closed authorization core of
  [ADR-0026](./0026-request-authorization-kit-core.md) remains unchanged.

### D3 — OTLP/HTTP JSON ingestion and Worker memory bounds

- `POST /v1/logs` and `POST /v1/metrics` accept `application/json` payloads conforming to the
  OTLP/HTTP JSON specification (`resourceLogs` and `resourceMetrics`). Non-JSON media types return
  HTTP 415; malformed JSON or invalid OTLP envelopes return HTTP 400 with an OTLP `Status` body.
- Request bodies are streamed and byte-counted against a strict cap (default 512 KiB; HTTP 413 on
  overflow) before JSON parsing so chunked payloads cannot exhaust the 128 MiB Worker isolate limit.
- Each request is bounded in record count (default 500 records per request); oversized batches are
  rejected cleanly before writing.
- D1 writes chunk multi-row `INSERT` statements to stay below D1's bound-parameter ceiling.
- Log records extract normalized indexed columns for agent/tool telemetry (`service_name`,
  `service_version`, `event_name`, `user_email`, `user_id`, `session_id`, `prompt_id`,
  `tool_name`, `skill_name`, `command_name`, `mcp_server`, `mcp_tool`, `model`, `success`,
  `decision`, `duration_ms`, `cost_usd`, `input_tokens`, `output_tokens`, `cache_read_tokens`,
  `cache_creation_tokens`, `error_type`, `error_message`) alongside bounded `attributes_json`.

### D4 — Privacy-by-default and bounded retention

- Every Organization defaults to `capture_content = false` (`otel_org_settings.capture_content = 0`)
  and `retention_days = 90` (configurable between 1 and 3650 days).
- When `capture_content` is false, prompt text, assistant response bodies, raw API bodies, tool
  outputs, and credential-like attributes (`authorization`, `secret`, `password`, `api_key`) are
  stripped before persistence; token counters (`input_tokens`, `output_tokens`, `cache_read_tokens`,
  `cache_creation_tokens`) and identifier attributes (`prompt.id`, `prompt_id`) are preserved.
- Individual attribute strings (including `tool_input`) are truncated to a strict character cap
  (default 2,048 chars), and `attributes_json` is bounded (default 16 KiB) while guaranteeing valid
  JSON.
- `purgeExpiredTelemetry` deletes rows whose `received_at` precedes each Organization's configured
  retention cutoff.

### D5 — Opt-in D1 schema set `otel`

- SQL DDL ships as `packages/db/kit-schema/0035_otel.sql` under the opt-in catalog set `otel`
  (`config/kit/kit-schema-modules.json`), with a byte-identical copy in the Kit journal
  (`apps/example-api/migrations/0035_otel.sql`).
- Products adopt the tables via `kit-schema-sync --modules core,audit,otel` and compose
  `otelDrizzleSchema` from `@kit/otel/schema`.
- Every read, summary, key-management, and purge query requires an explicit `orgId` predicate so
  cross-Organization reads or mutations are impossible by construction.
- Event and metric listing follow [ADR-0010](./0010-list-page-cursor-envelope.md) opaque keyset
  pagination.

## Alternatives rejected

| Alternative                                                    | Why rejected                                                                                        |
| -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Reuse `@kit/auth` `sk_` API keys for workstation OTLP headers  | Leaks REST/MCP authority to every workstation that receives Managed Settings                        |
| Workers Analytics Engine as primary store                      | Fixed 3-month retention cap and no direct transactional D1 joins with Organization state            |
| Self-hosted OpenTelemetry Collector + Prometheus/Loki on a VPS | Violates the Cloudflare-first zero-VPS product architecture                                         |
| OTLP/protobuf or gRPC in V1                                    | Adds heavy protobuf runtime overhead in Workers while target exporters support `http/json` natively |

## Consequences

- Products can add multi-tenant OTLP ingestion and analytics in one schema sync plus one Hono
  mount without duplicating OTLP parsing, privacy sanitization, or key verification.
- `/v1/traces` and R2 long-term raw payload offloading remain additive future extensions.
