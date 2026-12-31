# `@kit/otel`

Multi-tenant OpenTelemetry ingestion (OTLP/HTTP JSON and binary protobuf), write-only organization ingest keys, D1 schema, and org-scoped telemetry query repositories ([ADR-0030](../../docs/kit/architecture/adr/0030-otel-otlp-ingestion.md)).

## Subpaths

- `@kit/otel`: types, `otlp_` ingest key helpers, OTLP/HTTP JSON parsers, and attribute sanitizers.
- `@kit/otel/schema`: `otelDrizzleSchema` matching opt-in catalog set `otel` (`0035_otel.sql`), `otelTracesDrizzleSchema` matching set `otel_traces` (`0041_otel_traces.sql`), and `otelMetricLossesDrizzleSchema` matching set `otel_metric_losses` (`0043_otel_metric_losses.sql`).
- `@kit/otel/repos`: organization-scoped D1 repositories for key lifecycle, org settings, atomic ingestion, cursor-paginated listing, trace lookup, summary aggregations, and bounded retention purge.
- `@kit/otel/hono`: `createOtelIngestApp` mountable Hono app (`POST /v1/logs`, `POST /v1/metrics`, and `POST /v1/traces` on opt-in).

## Adoption

1. Sync the opt-in SQL schema set into your Product API:

```bash
bun --no-env-file --config=config/kit/bunfig.gates.toml --no-install \
  scripts/kit/kit-schema-sync.ts --app apps/<product>-api --modules core,audit,otel
```

2. Compose `otelDrizzleSchema` into your app Drizzle schema.
3. Mount `createOtelIngestApp` on your Worker (e.g. `app.route('/', createOtelIngestApp({ getDb: (c) => c.env.DB }))`).
4. Issue an `otlp_` ingest key via `createOtelIngestKey` and configure exporters with:
   - `OTEL_EXPORTER_OTLP_PROTOCOL=http/json` or `http/protobuf`
   - `OTEL_EXPORTER_OTLP_ENDPOINT=https://<host>`
   - `OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer otlp_<secret>`

   The endpoints accept `application/json` and `application/x-protobuf` with identity or gzip
   encoding. Responses use the request format. gRPC is not accepted.
5. Schedule retention: call `purgeExpiredTelemetry(db, { nowMs })` from a Cron trigger and repeat while the result has `hasMore: true`.
6. Optional traces: see [Traces (opt-in)](#traces-opt-in).
7. Optional loss markers: see [Metric loss markers (opt-in)](#metric-loss-markers-opt-in).
8. Optional record selection: see [Record selection (opt-in)](#record-selection-opt-in).
9. Optional earlier expiry of some events: see [Early event expiry (opt-in)](#early-event-expiry-opt-in).

## Traces (opt-in)

Traces stay off until a Product opts in; existing log and metric consumers need no change.

1. Sync `--modules core,audit,otel,otel_traces`, apply the synced migration, and compose
   `otelTracesDrizzleSchema`. Before the migration is applied, an export that stores spans
   answers 500 and writes nothing.
2. Mount with `createOtelIngestApp({ getDb, traces: true })`. Without `traces`, `/v1/traces`
   answers 404 and nothing reads `otel_spans`.
3. Read with `getOtelTrace(db, { orgId, traceId })` (at most 1,000 spans, ordered by start, with
   `truncated`) or `listOtelSpans` (cursor pages, filters on service, environment, status and
   root spans).
4. Schedule `purgeExpiredTraces(db, { nowMs })` next to `purgeExpiredTelemetry` and repeat while
   `hasMore` is true. It uses the same per-Organization retention.

Each span keeps its ids, microsecond start and end, kind, status code, service, release
(`service.version`) and environment when each is a plain technical token (letters, digits, `.`,
`_`, `+`, `-`, plus the SDK default `unknown_service:<executable>` for the service; anything else
is stored as unknown), operation family, HTTP method and HTTP status code. Span names, status
messages, URLs, query text, other attributes, events and links are never stored. Spans with
missing, malformed or zero ids, a self parent, missing times, a start after the end or an unknown
kind or status are rejected through `partialSuccess.rejectedSpans`. A retried span is stored once.

Send span times as decimal strings, as OTLP exporters do. A quoted time written with an exponent
is rejected with its span; a bare JSON number, exponent included, keeps only double precision, so
its fraction is truncated and two times within its rounding step compare as equal.

## Metric loss markers (opt-in)

Metric points rejected by the batch cap or without a usable value leave no row. With the
`otel_metric_losses` set applied, the ingest also records where they were lost, so a reader can
tell a period it holds every point of from one that lost points
([ADR-0030 D7](../../docs/kit/architecture/adr/0030-otel-otlp-ingestion.md#d7--opt-in-metric-loss-markers)).

1. Sync `--modules core,audit,otel,otel_metric_losses`, apply the synced migration, and compose
   `otelMetricLossesDrizzleSchema` if you query it with Drizzle. No code change: the ingest
   detects the table and then writes markers in the same transaction as the accepted points.
   Without the set, storage and responses are unchanged.
2. Schedule `purgeExpiredMetricLosses(db, { nowMs })` next to `purgeExpiredTelemetry` and repeat
   while `hasMore` is true. It uses the same per-Organization retention.

A marker holds the Organization, service, `deployment.environment.name`, metric name, the
5-minute bucket of its first lost time, the first and last lost times and a count; never a
value. A request writes at most 32 markers: past 32 scopes, the first 31 keep theirs and the
others fold into one marker with empty service, environment and metric that covers every scope
of the Organization, and close times merge. The environment is the one the point's stored
`attributes_json` would have kept; a lost point without a service or an environment is not
recorded. The set also adds
`otel_metrics.loss_tracked`: this receiver stores its points with `1`, in the same transaction
as their request's markers; existing rows and writers that do not record losses (an earlier
version, a rollback, `insertOtelMetrics` without `losses`) keep `0`. Until it sees the set, the
receiver checks for it at most once per 5 minutes, and on every request that rejects points.
Read the markers of a scope and of every scope of its Organization with
`first_at <= to AND last_at > from`, and the Organization's latest untracked receipt with
`max(received_at) … WHERE org_id = ? AND loss_tracked = 0`, in the same D1 batch as the points;
treat every time up to your exporter clock tolerance and one bucket after it, and every window
holding an untracked point of the scope, as possibly lost.

## Record selection (opt-in)

Without `select`, every accepted log record and metric point is stored. With it, your rule
decides per row
([ADR-0030 D8](../../docs/kit/architecture/adr/0030-otel-otlp-ingestion.md#d8--opt-in-record-selection-for-logs-and-metric-points)):

```ts
createOtelIngestApp({
  getDb,
  select: {
    // Same severity, different signal: keep failures only for one Organization.
    logs: (record) => record.orgId !== quietOrgId || record.errorType !== null,
    omitLogAttributes: (record) => (record.eventName === 'step.ok' ? ['step.detail'] : []),
    metrics: (point) => point.metricName !== 'synthetic.noise',
  },
})
```

- Each predicate is synchronous and receives one frozen row as it would be stored: privacy-filtered,
  with `orgId` from the authenticated key. It never sees the raw payload, the request or the key,
  and cannot rewrite the row. Return `true` to keep it, `false` to exclude it.
- `omitLogAttributes` runs only on kept logs, even without a `logs` predicate. Return an array
  of exact top-level attribute names, not paths. An empty array changes nothing; absent keys
  are ignored. The Kit removes only those members of `attributes_json`, not indexed columns.
  This neither recovers attributes lost to the cap nor counts as a rejection. Omitted values
  cannot be recovered by disabling the rule.
- The batch cap applies first and an excluded record keeps its slot. Kept rows are written in
  order, in the same atomic batch and admission recheck as before; a request whose records were
  all excluded reads admission in its write transaction and answers 401 when it was lost. Spans
  are never selected.
- Exporter-visible consequence: excluded records count in `partialSuccess.rejectedLogRecords` or
  `rejectedDataPoints`, once each, next to other rejections, and the message names the excluded
  count. Exporters may log a warning for each such response; do not export those warnings back to
  the same receiver.
- With the `otel_metric_losses` set, excluded points are marked as lost like rejected ones, so
  windows that miss them are not read as complete. Excluded log records leave no trace.
- Failure: a rule that throws, a non-boolean predicate result or an invalid omission list
  answers HTTP 500 (`Failed to select OTLP <signal>`) and stores nothing; exporters do not
  retry it. Names must be nonempty strings. `deployment.environment.name`, `kit.fingerprint`,
  `kit.runtime`, `trace_id`, `span_id` and `_truncated` are reserved.
- Opt out: remove `select` or the individual rule. No migration is needed.

## Early event expiry (opt-in)

`purgeExpiredTelemetry` keeps every event for its Organization's retention. With `earlyEvents`,
your App names events it no longer needs, and the same bounded purge deletes them sooner
([ADR-0030 D4](../../docs/kit/architecture/adr/0030-otel-otlp-ingestion.md#d4--privacy-by-default-and-bounded-retention)):

```ts
import { sql } from 'drizzle-orm'

await purgeExpiredTelemetry(db, {
  nowMs,
  earlyEvents: sql`
    SELECT d.org_id, d.event_id, ${7} AS retention_days
    FROM digested_events AS d
    WHERE d.digested_at <= ${nowMs}`,
})
```

- The relation is one `SELECT` projecting `org_id`, `event_id` (the event's `id`) and
  `retention_days`. An event expires early when a row matches both its Organization and its id
  exactly, as text, and `received_at < nowMs - retention_days` days. The cutoff is strict and
  ignores the observation time.
- `retention_days` must be a whole number from 1 to 3650. Any other value confers nothing. When
  several rows name an event, one valid and elapsed duration is enough.
- It only adds to the purge: ordinary expiry applies whatever the relation says, and an event
  outside the purge's Organization scope is never deleted. Metrics, spans and metric loss markers
  have no early rule.
- `limit`, the deletion counts and `hasMore` work as before; an event counts once.
- Trust: the relation is SQL that decides deletions. Write it in server code, bind its values and
  never build it from request input. Give your tables aliases and qualify your columns; do not
  refer to names used inside the purge. Write no double quote in its text: D1 can read a misspelled
  `"column"` as a string, so the call is refused. Drizzle tables, columns and `sql.identifier` are
  fine. If it reads the clock, pass the same `nowMs` to both. The purge evaluates it inside the
  DELETE, so evidence you remove or filter out beforehand no longer counts. Your App must stop
  naming an event as soon as it needs it again.
- Cost: each call evaluates the whole relation once and looks named events up by index. Keep it
  sparse: drop evidence for events already deleted. Its bound values share D1's limit of 100
  per statement with the purge.
- Failure: a relation that does not compile, uses a column its own tables lack, or fails while it
  runs rejects the call, and nothing is deleted, ordinary expiry and metrics included.
- Opt out: omit `earlyEvents`. The purge is then the ordinary one; no schema or setting depends on
  it. Events already deleted do not come back.

## Trace links on log records

A log record's OTLP `traceId` and `spanId` (hex in JSON, bytes in protobuf) are stored as the
`trace_id` and `span_id` attributes when they are well formed and non-zero; other values are
dropped. `listOtelEvents(db, { orgId, traceId })` returns the Organization's records linked to
that trace, for example `kit.exception` records next to `getOtelTrace`. No schema change: the
lookup reads `attributes_json`.

## Attribute truncation

`attributes_json` is capped by `maxAttributesBytes` (default 16 KiB; resource attributes, repeated
on every row, to 2 KiB of it). When a log record's attributes do not fit, the receiver keeps, in
order and each only if it fits with those already kept:

1. the attributes Kit queries select and count log records by: `deployment.environment.name`,
   `kit.fingerprint` and `kit.runtime` (scheduled application alerts read them), from the record
   or, when the record lacks one, its resource. On the resource they are outside its 2 KiB share,
   so only the row cap decides;
2. the trace link, `trace_id` then `span_id`;
3. `"_truncated": true`, then the smallest other attributes that still fit.

The trace link never takes the room of a query attribute, so a traced `kit.exception` stays
selected by the alert query. A query attribute larger than the cap on its own is dropped. Metric
data points keep the smallest attributes first.

## Request limits

Both formats use the same body, batch and privacy limits. An oversized received or decompressed
body returns 413. Malformed or over-nested input returns 400. Neither error writes rows. A valid
batch with more records than the batch limit returns OTLP partial success for the rejected records.

## Log event names

A log record's explicit `eventName` takes precedence, except for Rust `tracing` source locations
of the form `event <path>.rs:<line>`. The parser skips these default names and tries the
`event.name` and `name` record attributes in that order. With content capture off, `name` counts
only when its text is kept in `attributes_json` ([privacy](#privacy)): a sentence there is masked and
does not name the event. Without a name, the record uses `log` unless content capture is on and the
body is a valid event name.

## Privacy

Organizations start with `captureContent: false`: prompts, responses, tool inputs, outputs and parameters, and shell commands are dropped before storage. This includes the `arguments` and `output` attributes, workspace paths (`workspace.host_paths`) and the local login (`process.owner`). The same key rules apply to resource, log and metric point attributes, nested ones included, over JSON and protobuf. Events, metric values, account attribution, tool and session identifiers and token counts are kept.

With capture off, text in `attributes_json` is kept only under a metadata name the Kit recognizes or your App declares, at any depth, on resources, log records and metric points. Text under any other name is removed with its name, whatever its form. An attribute whose name holds a credential the Kit recognizes in values is dropped, at any depth. Numbers and booleans are kept unless their name is a content one. Sent as text, they are kept in any spelling under the names that feed numeric columns and under codes and statuses, and elsewhere as `true`, `false` or a decimal number of up to 40 characters; inside an error value, only recognized names keep them. The names are the list in [`text-metadata.ts`](src/privacy/text-metadata.ts): the attributes that feed columns, service, environment, runtime and host identity, trace links, `kit.*` alert keys, and error types and codes. Text under these names is kept up to 320 characters, the environment without that limit; longer text becomes the marker. That limit does not apply to a flag sent as text, nor to a number sent as text under a numeric or generic name, which only the string cap bounds, padding included (2,048 characters by default). Under the other names it does apply to numbers, so an oversized one under `error.code` becomes the marker. The short generic names `type`, `code`, `name`, `class`, `category`, `status` and `kind` keep a single token of up to 128 characters, a number or a flag; a sentence there becomes the marker.

An object or array keeps the members this filter allows. One this filter empties is removed, except at the top level under a recognized name: there it is stored as `{}` or `[]`, so that it never reads as an absent attribute. One sent empty stays empty. Byte caps choose attributes before this filter, so it never changes which others a row keeps.

Error text becomes the marker `[redacted]` in the `error_message` column and in `error`, `exception`, `stack`, error or exception message and stack attributes, where it is cut to the length of shorter text. An event with only an error message therefore still counts as an error. A structured `error` keeps its recognized types and codes.

Declare the other text attributes your App reads, by exact name, once for every Organization:

```ts
import { defineTextMetadata } from '@kit/otel'

createOtelIngestApp({
  getDb,
  textMetadata: defineTextMetadata({
    'app.profile': 'identifier', // one token, up to 192 characters
    'app.mode': ['sync', 'async'], // one of these exact values
    'app.models': { list: 'identifier' }, // comma-separated, up to 64 items of 128 characters
  }),
})
```

A value that does not fit its rule becomes the same `[redacted]` marker, so a `select` rule can still tell it from an absent attribute; the marker never fits a declared rule unless you list it. Text under undeclared names leaves no trace, names that contain `error` included: declare each one that a rule, a view or early expiry reads as a failure, such as `error_reason`, with a list of fixed values so that any other text becomes the marker. Numbers and flags stay as sent. `defineTextMetadata` throws on names that carry content, credentials or error text, on names the Kit already keeps, on more than 64 names, and on invalid rules. `select` rules run later and cannot recover removed text. The guarantee rests on names: a sender that puts a prompt under a recognized name, or in an attribute name, has it stored.

With `captureContent: true`, content attributes are stored too, for new ingestion only. In both modes, credential attributes are dropped, and stored strings have bearer tokens and key assignments redacted. Histogram and summary points keep their sum and count only. See [ADR-0030](../../docs/kit/architecture/adr/0030-otel-otlp-ingestion.md) D3–D5 for the full contract.
