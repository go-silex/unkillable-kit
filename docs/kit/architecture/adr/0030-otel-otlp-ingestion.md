---
title: 'ADR-0030 — Multi-tenant OTLP/HTTP ingestion and D1 query package (@kit/otel)'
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
  - 'go-silex/unkillable-kit#877'
summary: 'Multi-tenant OTLP/HTTP ingestion, write-only ingest keys and D1 storage (@kit/otel)'
---

# ADR-0030 — Multi-tenant OTLP/HTTP ingestion and D1 query package (`@kit/otel`)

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
  settings, atomic event/metric ingestion, ADR-0010 cursor-paginated listing, summary
  aggregations, and bounded retention purges.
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
  with zero ingestion gap. Revoking a key takes effect immediately, including for an upload already
  in flight: every write re-checks that the key is still active.
- A key authenticates only while its Organization row exists with `status = 'active'`, and every
  write re-checks it. Products that suspend or archive an Organization stop its ingestion, uploads
  in flight included, without touching its keys.
- Ingest keys carry no `@kit/auth` session, REST, or MCP authority, and `@kit/auth` `sk_` keys are
  explicitly refused on OTLP ingest routes. The closed authorization core of
  [ADR-0026](./0026-request-authorization-kit-core.md) remains unchanged.

### D3 — OTLP/HTTP ingestion and Worker memory bounds

- `POST /v1/logs` and `POST /v1/metrics` accept OTLP/HTTP JSON (`application/json`) and binary
  protobuf (`application/x-protobuf`). An empty export message is valid in either format. Other
  media types and content encodings other than `identity` or `gzip` return HTTP 415.
- Request bodies are streamed and byte-counted before decoding. A single cap (default 512 KiB;
  HTTP 413 on overflow) applies to declared length, received bytes and decompressed gzip bytes.
  This bounds buffered input against the 128 MiB Worker isolate limit.
- JSON and protobuf have depth limits of 64 for their respective structures. The binary decoder
  checks varints and child lengths against the enclosing message, skips unknown fields, and
  projects only fields needed by normalization from the wire envelope. Malformed inputs,
  invalid UTF-8 and over-nested or invalid envelopes return HTTP 400. Decode the whole envelope
  before any write, then use the same row normalizer, privacy rules and storage path for both formats.
- OTLP responses use the request format: an Export response on HTTP 200 (including partial
  success), or an OTLP `Status` on failure, including HTTP 500 when D1 fails during authentication
  or storage.
- Each request is bounded in record count (default 500 log records or metric data points). Records
  past the cap, invalid data points and metric data types the package does not recognise are not
  stored; the response reports them through OTLP `partialSuccess` while the accepted prefix is
  stored. Records an opt-in selection excludes (D8) are reported the same way.
- Accepted rows are written in one D1 batch (one transaction): each statement binds its rows as one
  JSON array read through `json_each`, so the bound-parameter count stays constant. A request is
  either stored whole or not at all.
- Log records extract normalized indexed columns for agent/tool telemetry (`service_name`,
  `service_version`, `event_name`, `user_email`, `user_id`, `session_id`, `prompt_id`,
  `tool_name`, `skill_name`, `command_name`, `mcp_server`, `mcp_tool`, `model`, `success`,
  `decision`, `duration_ms`, `cost_usd`, `input_tokens`, `output_tokens`, `cache_read_tokens`,
  `cache_creation_tokens`, `error_type`, `error_message`) alongside bounded `attributes_json`.
  Counters outside their range (tokens above 10¹², negative values) are stored as unknown.
- `event_name` comes from the record `eventName` unless it is a Rust `tracing` source location
  (`event <path>.rs:<line>`), then from the `event.name` or `name` attribute. The log body names
  the event only when the Organization captures content; otherwise unnamed records are stored as `log`.

### D4 — Privacy-by-default and bounded retention

- Every Organization defaults to `capture_content = false` (`otel_org_settings.capture_content = 0`)
  and `retention_days = 90` (configurable between 1 and 3650 days). A settings update writes only
  the fields it supplies, in one atomic upsert.
- Attribute keys are trimmed; keys that are empty, longer than 256 characters or contain control
  characters are dropped. Credential-like attributes (`authorization`, `secret`, `password`,
  `api_key`, `token`, `credentials`, `cookie`, and their variants) are always dropped.
- When `capture_content` is false, prompt text, assistant response bodies, raw API bodies, tool
  inputs, outputs and parameters, and shell commands are dropped before persistence; token
  counters and identifier attributes (`prompt.id`, `prompt_id`) are preserved.
- String attributes that hold JSON (such as `tool_parameters`) are decoded before filtering, so the
  same key rules apply inside them; JSON strings too large to decode (over 64 KiB) are dropped.
  Every stored string, normalized columns (`event_name`, `tool_name`, metric names…) and
  `error_message` included, has NULs removed, then bearer tokens, known key formats and credential
  assignments (`password=…`, `"token": …`) redacted, then its length capped. Redaction is defense
  in depth against accidental leaks of well-formed credentials. It cannot recognise a credential
  that an exporter deliberately obfuscates; only holders of the Organization's own ingest keys
  can write, and the structural guarantees remain key-based dropping and content capture off.
- Individual attribute strings are truncated to a strict character cap (default 2,048 chars).
  `attributes_json` is bounded (default 16 KiB; resource attributes, repeated on every row, to
  2 KiB) by dropping the largest attributes first and adding `"_truncated": true`, so it stays
  valid JSON. Log records keep first, in order and each only if it fits, the attributes Kit
  queries filter and count on (`deployment.environment.name`, `kit.fingerprint`, `kit.runtime`),
  then the `trace_id` and `span_id` trace link, so the link never displaces them.
- `purgeExpiredTelemetry` deletes rows whose `received_at` precedes each Organization's configured
  retention cutoff, for one Organization or for every Organization that has issued an ingest key.
  Each call deletes at most `limit` rows per table (default 5,000) and returns `hasMore`, so a Cron
  job loops until the backlog is gone without exceeding D1 limits.

### D5 — Opt-in D1 schema set `otel`

- SQL DDL ships as `packages/db/kit-schema/0035_otel.sql` under the opt-in catalog set `otel`
  (`config/kit/kit-schema-modules.json`), with a byte-identical copy in the Kit journal
  (`apps/example-api/migrations/0035_otel.sql`).
- Products adopt the tables via `kit-schema-sync --modules core,audit,otel` and compose
  `otelDrizzleSchema` from `@kit/otel/schema`.
- Every read, summary, key-management, and Organization-scoped purge query requires an explicit
  `orgId` predicate so cross-Organization reads or mutations are impossible by construction. Rows
  take their `org_id` from the authenticated key, never from the payload.
- Event and metric listing follow [ADR-0010](./0010-list-page-cursor-envelope.md) opaque keyset
  pagination ordered by `(timestamp, id)`.
- `otel_metrics` stores one row per data point with `metric_type` (`sum`, `gauge`, `histogram`,
  `exponential_histogram`, `summary`), `start_at`, `temporality`, and `is_monotonic`. Sums and
  gauges store `value`. Histogram-family and summary points store their `sum` in `value` and their
  observation count in `point_count`; buckets and quantiles are not retained.
- `getOtelSummary` returns totals (events, errors, sessions, users, cost and tokens), top skills,
  tools and users, and a daily series over a time window. Errors count failed records and records
  carrying an error type or message.

### D6 — Opt-in trace spans

- `createOtelIngestApp({ traces: true })` also serves `POST /v1/traces`, with the D2 keys and the
  D3 formats, encodings, limits, response formats and all-or-nothing write. Without the option the
  route is not mounted, and logs, metrics and `purgeExpiredTelemetry` never read span storage.
- The table ships in the separate opt-in set `otel_traces` (`0041_otel_traces.sql`, requires
  `otel`). Products compose `otelTracesDrizzleSchema` and adopt it with
  `kit-schema-sync --modules core,audit,otel,otel_traces`; deployments without it keep working.
- `otel_spans` stores a structural projection only: trace, span and optional parent ids
  (lowercase hex), start and end times in epoch microseconds, kind, status code, resource
  `service.name`, `service.version` (the release) and `deployment.environment.name` (or legacy
  `deployment.environment`) when each is a plain technical token (letters, digits, `.`, `_`,
  `+`, `-`, plus the SDK default `unknown_service:<executable>` for the service; otherwise
  unknown), an operation family inferred from semantic-convention attribute keys
  (`http`, `rpc`, `db`, `messaging`, `gen_ai`, `faas`), a known HTTP method or `_OTHER`, and an
  HTTP status code between 100 and 599. Span names, status messages, URLs, query text, other
  attributes, events and links are decoded for validation and never stored; content capture
  does not change this.
- A span is rejected and counted in `partialSuccess.rejectedSpans` when its trace or span id is
  missing, malformed or all zeros, its parent id is malformed, all zeros or its own id, a time is
  missing or zero, its start follows its end (compared in nanoseconds), or its kind or status
  code is unknown. Spans past the batch cap are rejected the same way. The database checks repeat
  these bounds. Times are exact as decimal strings; a quoted time with an exponent rejects its
  span, and a bare JSON number keeps only double precision.
- A span is unique per Organization, trace and span id; an exporter retry stores it once. The
  write batch reads key admission and records the key's throttled use in the same transaction as
  its inserts, and answers 401, writing nothing, when the key was revoked or its Organization
  suspended meanwhile, even when every span was rejected. A failed or malformed request leaves
  key usage unchanged.
- `getOtelTrace` returns one Organization's spans of a trace ordered by start time, at most 1,000
  with a `truncated` flag. `listOtelSpans` lists spans with ADR-0010 pagination on
  `(start_time_us, id)`. `purgeExpiredTraces` applies the D4 retention window and limit to spans.

### D7 — Opt-in metric loss markers

- A rejected metric data point (past the batch cap, without a usable value, or excluded by the
  D8 selection) leaves no row, so a reader cannot tell a period it holds every point of from one
  that lost points. When the opt-in
  set `otel_metric_losses` (`0043_otel_metric_losses.sql`, requires `otel`) is applied, the
  receiver records where points were lost, never what they held: one `otel_metric_losses` row per
  Organization, service (`service.name`), environment (`deployment.environment.name` as the
  point's `attributes_json` would have stored it, after the same merge and byte caps), metric name and
  5-minute bucket (aligned on the Unix epoch) of the lost points' first time, with the first and
  last lost times, a saturating count and the latest `received_at`. A point's time is the one its
  row would have had. A point without a service or an environment, which no scoped reader can
  match, is not recorded.
- Writes are bounded per request, never per lost point: at most 32 rows. When more than 32
  scopes lose points, the first 31 keep their own markers and the remaining ones fold into one
  marker with empty service, environment and metric, which stands for every scope of the
  Organization; each scope then merges its buckets across the smallest gaps. A merged marker may
  cover times without loss, never the reverse. Repeated losses upsert into the same row per scope
  and bucket.
- Markers commit in the same D1 batch as the accepted points, bound to the key's Organization and
  re-checking key admission. The OTLP response and its `partialSuccess` count are unchanged.
- The receiver writes markers only when the table exists: it checks `sqlite_master` (below),
  then remembers a positive answer per database. Deployments without the set store and answer
  exactly as before, with at most that one read per 5 minutes per isolate and one per request
  that rejects points. `purgeExpiredMetricLosses` applies the D4 retention to markers by their
  latest `received_at`.
- Whether a write recorded its losses is stored with its points, not as a time: a receiver that
  does not write markers (before the set, a D1 migration applied before the Worker deploy, a
  code-only rollback, an older version still serving) may drop points unmarked at any time.
  The set adds `otel_metrics.loss_tracked`, default `0`. The receiver writes `1` only in the
  same batch as the markers of every point that request rejected (none when it rejected none).
  Existing rows and every other writer keep `0`, so they fail closed. A partial index on
  `(org_id, received_at) WHERE loss_tracked = 0` finds an Organization's latest such receipt.
  Until the receiver sees the set it re-checks on every request that rejects points and at most
  once per bucket otherwise, writing `0` meanwhile.
- Readers scoped to an Organization, service and environment treat a period overlapping a
  marker of that scope or of every scope of the Organization as incompletely stored, and so is
  every period up to one hour and one bucket after the Organization's latest untracked receipt:
  such a request may have dropped points of any service, stamped up to its receipt plus the
  exporter clock tolerance (one hour). Exporter times are client data, so they never extend
  that period for other scopes; a window holding an untracked point of the reader's own scope
  is incomplete whatever its time. They read markers, that receipt and the points in one D1 batch
  (one transaction) so that they never see points without the markers committed with them. The
  scheduled application alerts
  ([observability](../../observability.md#scheduled-application-alerts-opt-in)) do so. An older
  receiver's request that stores no point at all, or drops every point of a window stamped more
  than one hour after its receipt, leaves no trace.

### D8 — Opt-in record selection for logs and metric points

- `createOtelIngestApp({ select })` lets a Product decide which log records and metric data
  points to store; the Kit owns where the decision applies, the Product owns the rule. Without
  `select`, or without a predicate for a signal, every accepted record is stored as before.
  Spans are never selected (D6). The Kit ships no built-in rule.
- `select.logs` and `select.metrics` are synchronous predicates. Each receives one normalized row
  as D3 and D4 would store it: after privacy filtering and content capture, bound to the
  authenticated key's Organization (`orgId`), never the raw payload, the request or the
  credential. The row is frozen: a predicate cannot rewrite it or change its Organization.
  `true` keeps the row, `false` excludes it. Per-Organization rules branch on `orgId`.
- Selection runs after authentication, parsing, the D3 limits and the batch cap, and before any
  write. The cap counts every record it admitted, so an excluded record never frees a slot for
  a later one. Kept rows keep their order and are written in the same atomic batch, with the same
  admission recheck: losing admission still answers 401 and writes nothing. A request whose
  records were all excluded stores no row to prove admission, so its write batch reads admission
  after its loss markers, in the same transaction, and answers 401 when it was lost.
- A predicate that throws or answers anything but a boolean fails the request with HTTP 500
  (`Failed to select OTLP <signal>`) before any row, marker or protobuf key usage is written.
  The JSON routes record key usage on authentication, as for any other failure. OTLP exporters
  do not retry HTTP 500, so the whole batch is lost.
- Excluded records count in `partialSuccess.rejectedLogRecords` or
  `partialSuccess.rejectedDataPoints` with the D3 rejections, each record once; the message
  names how many the selection excluded. Exporters may surface every such partial success as a
  warning: a rule that excludes on every export produces recurring warnings, and a Product must
  not export those warnings back to the same receiver.
- An excluded metric point is a lost point for D7: with the `otel_metric_losses` set, it is
  marked like a rejected point of the same scope, in the same batch, with the same 32-marker
  bound and the same fold, past 32 scopes, into a marker for every scope of the Organization.
  A point without a service or an environment is not marked, as in D7. A reader that follows D7
  therefore does not treat a scoped window that lost selected points as complete; without the
  set, the D7 untracked-receipt rule applies. Excluded log records leave no trace beyond the
  response count: a log reader cannot tell an excluded record from one never sent.

## Alternatives rejected

| Alternative                                                    | Why rejected                                                                                                                  |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Reuse `@kit/auth` `sk_` API keys for workstation OTLP headers  | Leaks REST/MCP authority to every workstation that receives Managed Settings                                                  |
| Workers Analytics Engine as primary store                      | Fixed 3-month retention cap and no direct transactional D1 joins with Organization state                                      |
| Self-hosted OpenTelemetry Collector + Prometheus/Loki on a VPS | Violates the Cloudflare-first zero-VPS product architecture                                                                   |
| General-purpose protobuf runtime or OTLP/gRPC                  | The bounded HTTP wire decoder supports protobuf-only exporters without carrying a general-purpose runtime or a gRPC transport |
| Product-assigned ids written row by row in several batches     | A failure between batches would store part of a request the exporter then retries, duplicating rows                           |

## Consequences

- Products can add multi-tenant OTLP ingestion and analytics in one schema sync plus one Hono
  mount without duplicating OTLP parsing, privacy sanitization, or key verification.
- `/v1/traces` ships as the opt-in extension D6; R2 long-term raw payload offloading remains an
  additive future extension.
