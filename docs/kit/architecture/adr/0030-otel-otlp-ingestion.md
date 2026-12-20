---
title: 'ADR-0030 — Multi-tenant OTLP/HTTP ingestion and D1 query package (@kit/otel)'
status: accepted
normative: true
date: 2026-12-11
axial: false
summary: 'Multi-tenant OTLP/HTTP ingestion, write-only ingest keys and D1 storage (@kit/otel)'
---

# ADR-0030 — Multi-tenant OTLP/HTTP ingestion and D1 query package (`@kit/otel`)

## Context

Products need Cloudflare-native ingestion of OTLP logs and metrics from CLI agents and services, without a collector or an external observability service. In a managed workstation rollout every member receives the same exporter header. A general `sk_` API key in that header would hand REST or MCP authority to every workstation.

## Decision

`@kit/otel` exports pure ingest helpers, an opt-in Drizzle schema, Organization-scoped repositories, and a Hono app for `POST /v1/logs` and `POST /v1/metrics`. Product dashboards, admin routes, Cron and MCP reads stay in the Product. Ingest authenticates with dedicated `otlp_` keys: shown once, stored as a lookup prefix plus a SHA-256 digest, checked in constant time. Several active keys per Organization allow rotation without a gap. A key works only while it is active and its Organization is `active`; every write rechecks both, including an upload already in flight. These keys carry no session, REST or MCP authority, and `sk_` keys are refused. [ADR-0026](./0026-request-authorization-kit-core.md) is unchanged.

JSON and protobuf are accepted; other media types and encodings other than identity or gzip are 415. Bodies are counted before decode (default 512 KiB, else 413). Depth, record count (default 500) and string size are capped. Decode the whole envelope before any write. One D1 batch stores the accepted prefix or nothing. Rows take `org_id` from the key, never from the payload. Overflow, invalid points and unrecognised metric types are reported as OTLP `partialSuccess` and are not stored. Listing uses the opaque keyset page of [ADR-0010](./0010-list-page-cursor-envelope.md).

Privacy defaults to content capture off and 90-day retention (1 to 3650 days). Credential-like attributes are always dropped. With capture off, prompts, tool inputs and outputs, and shell commands are dropped before persistence; counters and identifier attributes remain. Redaction is defense in depth, not a substitute for those drops. Histogram buckets and quantiles are not retained.

Opt-in traces (`POST /v1/traces`, separate schema set) store a structural projection only: ids, times, kind, status, service and environment tokens. Span names, URLs, attributes and events are validated and never stored. A span is unique per Organization, trace and span id, so an exporter retry does not duplicate it. Opt-in loss markers record rejected or excluded metric points so a reader does not treat an incomplete window as complete. An optional `select` predicate sees the frozen normalized row after privacy filtering and can exclude it, not rewrite it or change its Organization. An excluded metric point is a loss; an excluded log leaves only the response count.

## Rejected alternatives

Reusing `sk_` keys for workstation headers. Workers Analytics Engine as the primary store. A self-hosted collector. A general protobuf runtime or OTLP/gRPC. Product-assigned ids written across several batches, which would duplicate rows when an exporter retries a partial write.

## Invariants

- Ingest authority is the `otlp_` key alone. Cross-Organization reads are impossible without an explicit `orgId` predicate the caller does not control.
- A request is stored whole or not at all. Losing admission answers 401 and writes nothing.
- Content capture off is the default. Traces never store payload text, even when capture is on.
- Selection cannot free a capped slot for a later record, and a throwing predicate fails the request before any write.
