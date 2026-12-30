---
title: 'ADR-0030 — Multi-tenant OTLP/HTTP ingestion and D1 query package (@kit/otel)'
status: accepted
normative: true
date: 2026-12-11
amended: 2026-12-30
supersedes_notes: >
  2026-12-30: D8 permits omission of named attributes from kept logs.
  2026-12-27: D4 adds the opt-in early expiry of log events
  (go-silex/unkillable-kit#1022).
  2026-12-21: Editorial condensation; listings duplicated by current sources
  removed; no decision changed (go-silex/unkillable-kit#899).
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

Products need a Cloudflare-native way to ingest OpenTelemetry Protocol (OTLP) logs and metrics
from CLI agents, coding assistants and services without a collector or an external observability
SaaS. In managed workstation deployments every member of an Organization receives the same
exporter header, so a general-purpose user-bound `sk_` key would expose REST or MCP authority to
every workstation.

## Decision

### D1 — Package boundaries and subpath exports

`@kit/otel` is a Kit Package with four subpath exports and no Product domain strings. Product
dashboards, Organization administration, Cron triggers and MCP read tools stay Product-owned in
`apps/<product>-*`. Subpaths and routes are the
[Package README](../../../../packages/otel/README.md#subpaths); adoption is
[the same README](../../../../packages/otel/README.md#adoption).

### D2 — Dedicated write-only organization ingest keys (`otlp_`)

OTLP ingestion authenticates only with dedicated per-Organization keys. Plaintext is the `otlp_`
prefix plus 48 random hex characters, returned once; storage keeps the 12-character lookup prefix
and the lowercase SHA-256 digest, compared in constant time
([`keys.ts`](../../../../packages/otel/src/keys.ts)). Several active keys per Organization allow
rotation with no ingestion gap. Revoking a key, and an Organization whose row is not
`status = 'active'`, stops ingestion on the next write, including an upload already in flight.
Ingest keys carry no `@kit/auth` session, REST or MCP authority, and `sk_` keys are refused. The
closed authorization core of [ADR-0026](./0026-request-authorization-kit-core.md) is unchanged.

### D3 — OTLP/HTTP ingestion and Worker memory bounds

`POST /v1/logs` and `POST /v1/metrics` accept OTLP/HTTP JSON and binary protobuf, including an
empty export. Other media types, and encodings other than `identity` or `gzip`, return HTTP 415.
Bodies are streamed and byte-counted before decoding. One cap (default 512 KiB; HTTP 413) applies
to declared length, received bytes and decompressed gzip, so buffered input stays inside the 128
MiB Worker isolate limit. Depth is 64; malformed input, invalid UTF-8 and invalid envelopes return
HTTP 400. The binary decoder skips unknown fields and checks child lengths against the enclosing
message. Decode the whole envelope before any write, then one normalizer, the D4 rules and one
storage path serve both formats. The response uses the request format: an Export response on
HTTP 200, including partial success, or an OTLP `Status` on failure, including when D1 fails
during authentication or storage. Each request is capped (default 500 log records or metric
points). Records past the cap, invalid points, unrecognised metric types and D8 exclusions are
not stored; `partialSuccess` reports them and the accepted prefix is stored. Accepted rows are one
D1 batch: the request is stored whole or not at all. Indexed agent/tool columns are `otel_events`
in [`0035_otel.sql`](../../../../packages/db/kit-schema/0035_otel.sql). Counters outside their
range (tokens above 10¹², negatives) are stored as unknown. Event-name resolution is the
[README](../../../../packages/otel/README.md#log-event-names); numeric defaults are
[`types.ts`](../../../../packages/otel/src/types.ts).

### D4 — Privacy-by-default and bounded retention

Every Organization defaults to content capture off and 90 days retention, configurable from 1 to
3650 days. A settings update writes only the fields it supplies, in one atomic upsert. Attribute
keys that are empty, longer than 256 characters or contain control characters are dropped.
Credential-like keys are always dropped. With capture off, prompt and response text, raw API
bodies, tool inputs, outputs and parameters, and shell commands are dropped before persistence;
token counters and identifier attributes (`prompt.id`, `prompt_id`) are kept. JSON-encoded
attribute strings are decoded so the same key rules apply inside them; a string too large to
decode (over 64 KiB) is dropped rather than stored unfiltered. The key matcher and the preserved
identifiers are [`sanitize.ts`](../../../../packages/otel/src/sanitize.ts). Every stored string,
normalized columns and `error_message` included, has NULs removed, then bearer tokens, known key
formats and credential assignments redacted, then its length capped. Redaction
cannot recognise a credential an exporter deliberately obfuscates; only holders of the
Organization's ingest keys can write, and the structural guarantees remain key dropping and
capture off.
Individual attribute strings are truncated to a strict character cap (default 2,048 chars).
Truncation of `attributes_json`, including the query attributes kept ahead of the trace link, is in the
[README](../../../../packages/otel/README.md#attribute-truncation). `purgeExpiredTelemetry`
deletes rows whose `received_at` precedes each Organization's cutoff, for one Organization or
every Organization that has issued an ingest key, at most `limit` rows per table per call
(default 5,000), and returns `hasMore`.

`purgeExpiredTelemetry({ earlyEvents })` lets a Product expire some log events sooner. The Kit owns
deletion, Organization scope, time bounds and batch accounting; the Product owns only the evidence,
a trusted server-authored SQL relation of `org_id`, `event_id` and `retention_days`. The bounded
event DELETE evaluates it before its limit, so protected rows cannot stall progress and evidence
read earlier cannot outlive its withdrawal. Both identifiers match exactly within the purge scope,
the duration must be a whole number in the range above, and the cutoff stays on `received_at`,
strictly. Ordinary expiry always suffices, so the relation can add deletions but never delay one.
Metrics, spans and loss markers have no early rule. The Kit ships no built-in policy. Without the
option the purge is unchanged. The relation is trusted code, not a sandbox: a wrong one deletes
events the Product still needs, within the scope. One that does not compile, names a column its own
tables lack, or fails while running fails the whole batch and deletes nothing. Use is the
[README](../../../../packages/otel/README.md#early-event-expiry-opt-in).

### D5 — Opt-in D1 schema set `otel`

DDL ships as `packages/db/kit-schema/0035_otel.sql` under the opt-in catalog set `otel`
(`config/kit/kit-schema-modules.json`), with a byte-identical copy in the Kit journal
(`apps/example-api/migrations/0035_otel.sql`). Products adopt it as the
[README](../../../../packages/otel/README.md#adoption) describes. Every read, summary,
key-management and Organization-scoped purge requires an explicit `orgId`, so a cross-Organization
read or mutation is impossible by construction. Rows take `org_id` from the authenticated key,
never from the payload. Listing follows [ADR-0010](./0010-list-page-cursor-envelope.md) on
`(timestamp, id)`. Histogram-family and summary points store their sum and observation count
only; buckets and quantiles are not retained. `getOtelSummary` returns org-scoped totals, top
skills, tools and users, and a daily series; an error is a failed record or one carrying an error
type or message.

### D6 — Opt-in trace spans

`createOtelIngestApp({ traces: true })` also serves `POST /v1/traces`, with the D2 keys and the
D3 formats, encodings, limits, response formats and all-or-nothing write. Without the option the
route is not mounted, and logs, metrics and `purgeExpiredTelemetry` never read span storage. The
table is the separate opt-in set `otel_traces`
([`0041_otel_traces.sql`](../../../../packages/db/kit-schema/0041_otel_traces.sql), requires
`otel`); deployments without it keep working. A span is a structural projection only: names,
status messages, URLs, query text, other attributes, events and links are decoded for validation
and never stored, and content capture does not change that. Rejection bounds, the technical-token
projection, `getOtelTrace` (at most 1,000 spans, `truncated`), `listOtelSpans` (ADR-0010 on
`(start_time_us, id)`) and `purgeExpiredTraces` (the D4 window and limit) are the
[README](../../../../packages/otel/README.md#traces-opt-in) and that migration. A span is unique
per Organization, trace and span id, so an exporter retry stores it once. The write reads key
admission and records throttled key use in the same transaction, and answers 401, writing
nothing, when the key was revoked or the Organization suspended, even when every span was
rejected. A failed or malformed request leaves key usage unchanged.

### D7 — Opt-in metric loss markers

A rejected metric point (past the batch cap, without a usable value, or excluded by D8) leaves no
row, so a reader cannot tell a period it holds every point of from one that lost points. With the
opt-in set `otel_metric_losses`
([`0043_otel_metric_losses.sql`](../../../../packages/db/kit-schema/0043_otel_metric_losses.sql),
requires `otel`), the receiver records where points were lost, never what they held: one row per
Organization, service, environment (as the point's stored attributes would have kept
`deployment.environment.name`), metric name and 5-minute epoch bucket. A point without a service
or an environment, which no scoped reader can match, is not recorded. At most 32 markers per
request; past 32 scopes the first 31 keep their own and the rest fold into one marker with empty
service, environment and metric, which stands for every scope of the Organization. A merged
marker may cover times without loss, never the reverse. Markers commit in the same D1 batch as
the accepted points, bound to the key's Organization and re-checking admission. `partialSuccess`
is unchanged. The receiver writes markers only when the table exists; without the set, storage
and responses are unchanged. `purgeExpiredMetricLosses` applies the D4 window by the latest
`received_at`. Whether a write recorded its losses is stored with its points, not as a time: a
receiver that does not write markers may drop points unmarked at any time. `loss_tracked`
defaults to 0 and fails closed; the receiver writes 1 only in the same batch as the markers of
every point that request rejected (none when it rejected none). Readers scoped to an Organization,
service and environment treat a period overlapping a marker of that scope, or of every scope of
the Organization, as incompletely stored, and so is every period up to one hour and one bucket
after the Organization's latest untracked receipt: that request may have dropped points of any
service, stamped up to its receipt plus the exporter clock tolerance (one hour). Exporter times
are client data, so they never extend that period for other scopes; a window holding an untracked
point of the reader's own scope is incomplete whatever its time. Markers, that receipt and the
points are read in one D1 batch. The scheduled application alerts
([observability](../../observability.md#scheduled-application-alerts-opt-in)) do so. An older
receiver's request that stores no point at all, or drops every point of a window stamped more
than one hour after its receipt, leaves no trace. Detection cadence and the read query are the
[README](../../../../packages/otel/README.md#metric-loss-markers-opt-in).

### D8 — Opt-in record selection for logs and metric points

`createOtelIngestApp({ select })` lets a Product decide which log records and metric points to
store; the Kit owns where the decision applies, the Product owns the rule. Without `select`, or
without a predicate for a signal, every accepted record is stored as before. Spans are never
selected (D6). The Kit ships no built-in rule. `select.logs` and `select.metrics` are synchronous
predicates. Each receives one frozen normalized row, as D3 and D4 would store it, bound to the
authenticated key's Organization (`orgId`), never the raw payload, the request or the credential;
a predicate cannot rewrite the row or change its Organization. `true` keeps the row, `false`
excludes it. Selection runs after authentication, parsing, the D3 limits and the batch cap, and
before any write. The cap counts every record it admitted, so an exclusion never frees a slot.
Kept rows keep their order in the same atomic batch and admission recheck: losing admission still
answers 401 and writes nothing. A request whose records were all excluded stores no row to prove
admission, so its write batch reads admission after its loss markers, in the same transaction,
and answers 401 when it was lost. A predicate that throws or answers anything but a boolean fails
the request with HTTP 500 (`Failed to select OTLP <signal>`) before any row, marker or protobuf
key usage is written. JSON routes record key usage on authentication, as for any other failure.
Exporters do not retry HTTP 500, so the whole batch is lost. Excluded records count once in
`partialSuccess.rejectedLogRecords` or `partialSuccess.rejectedDataPoints` with the D3
rejections; the message names how many the selection excluded. A rule that excludes on every
export produces recurring exporter warnings, and a Product must not export those warnings back to
the same receiver. An excluded metric point is a lost point for D7, with the same batch, the same
32-marker bound and the same every-scope fold; a point without a service or an environment is not
marked. Without the set, the D7 untracked-receipt rule applies. Excluded log records leave no
trace beyond the response count.

`select.omitLogAttributes` may reduce the detail of a kept log without losing the event.
This synchronous rule receives the same frozen row after the log predicate, or every admitted
log when there is no predicate. It returns an array of nonempty strings naming exact top-level
members of `attributes_json`. Only the Kit removes them. Absent names have no effect. Names
used for alert queries, trace links or the truncation marker are reserved
([list](../../../../packages/otel/README.md#record-selection-opt-in)). A reserved name, invalid
result or exception fails the batch like a predicate failure. Omission changes neither the
other columns nor the response counts, and never reclaims room for previously dropped values.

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
