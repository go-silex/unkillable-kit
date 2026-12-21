# Request tracing

Part of [observability](observability.md).

`@kit/observability` also records request traces, opt-in and next to exception capture. A
traced browser request, its server handler and the handler's database and outbound calls share
one W3C trace id; the receiving [`@kit/otel`](../../packages/otel/README.md#traces-opt-in)
stores each span with its parent, times, kind and status. Exceptions captured during a recorded
request carry its trace and span ids, and `listOtelEvents(db, { orgId, traceId })` finds them.
A trace id is a lookup aid within one Organization's telemetry, never an authorization.

Nothing is patched and `fetch` is never wrapped: only Kit-owned call sites are instrumented.
The server awaits `createTracer(...).startRequest(request)` and wraps work in `trace.db(run)`
and `trace.fetch(url, init)`; results and exceptions pass through unchanged. In the browser,
`createApiClient({ trace: createBrowserTracer(...) })` from `@kit/api-client` traces API client
calls. Other `fetch` calls are not traced and get no trace context.

- **Identity and sampling stay on the server.** An incoming `traceparent` is parsed strictly
  (version, length, lowercase hex, non-zero ids); anything else starts a fresh trace with random
  ids. The sender's sampled flag is ignored: the server samples from an HMAC of the trace id
  keyed by its ingest key, with its configured ratio. The API and its browser relay agree
  without shared state, and a caller cannot choose a trace id that forces or avoids recording.
  Service, version, environment and span times come from server configuration and the server
  clock.
- **Propagation only to approved origins.** `trace.fetch` is an instrumented call, not a
  `fetch` substitute. It takes an absolute URL and `{ method, headers, body, signal }` (a
  string-record of headers; a body other than a stream), reads each field once inside its
  client span and sends `fetch(url, { method, headers, body, signal, redirect: 'manual' })`. A
  redirect is returned to the handler, never followed. A caller's `traceparent` is dropped; the
  tracer's is set only for an origin in `propagateTo`. An invalid URL, header or option rejects
  and the span records the error. Use plain `fetch` for any other request; it is not traced.
  With the `trace` option, `@kit/api-client` removes any caller `traceparent` from every call,
  parses the URL once against `document.baseURI` and sends that serialized URL, sends calls
  without an explicit `redirect` (outside `no-cors`) as `redirect: 'error'`, and sets the
  browser tracer's `traceparent` only when its `start` accepts that URL: an HTTPS URL on an
  approved HTTPS origin, redirect `manual` or `error`, outside `no-cors`, and not paused, capped
  or torn down. The browser tracer ignores non-HTTPS `propagateTo` entries, so a browser upgrade
  of an `http` request never carries trace context; an `http` API, such as local development,
  is not traced. A tracer that throws, or returns an unusable header value, never changes the
  call: it is sent untraced. The relay uses `keepalive` only for the flush on page hide. No
  `tracestate` or baggage is read or written.
- **Spans hold no content.** Fixed names, kind, status, times, HTTP method and status code, and
  `db.system.name`. Never a URL, route, query, SQL text, header, payload or error message.
  Browser spans reach the API relay as `{ traceId, spanId, method, status, durationMs, ageMs }`;
  the relay rejects any other field and never holds or returns the ingest key.

## Cost controls

| Control                                    | Default                | Effect                                                       |
| ------------------------------------------ | ---------------------- | ------------------------------------------------------------ |
| `sampleRatio`                              | `0.1` in `example-api` | Share of traces recorded; unsampled traffic exports nothing  |
| `maxSpansPerTrace`                         | 32                     | Extra child operations run untraced                          |
| `spansPerMinute` / `browserSpansPerMinute` | 600 / 120 per isolate  | Batches beyond are dropped; the relay counts all spans       |
| `maxExportBytes`                           | 64 KiB                 | Larger batches are dropped                                   |
| `timeoutMs` / `maxInFlight`                | 3 s / 4                | `end()` waits at most `timeoutMs`; a slot ends with its send |
| Browser `maxSpansPerPage`                  | 50                     | Spans relayed per page lifetime; `404` stops, `429` pauses   |
| Browser `sendTimeoutMs`                    | 10 s                   | A relay request past it is aborted and its batch dropped     |

Each dropped batch calls `onDrop` with a fixed reason (`example-api` logs
`trace_export_dropped`); export failures never change the response or become exceptions.
Every recorded span is one `otel_spans` row until retention purges it.

## Enable tracing in the Example Apps

1. Enable exception export first ([above](observability.md#enable-it-in-the-example-apps)). The receiving
   `@kit/otel` must accept traces: mount it with `traces: true` and apply the `otel_traces` set.
2. On `example-api`, set `OBSERVABILITY_OTLP_TRACES_ENDPOINT` (the full URL ending in
   `/v1/traces`). The ingest key is shared with exception export. Optionally set
   `OBSERVABILITY_TRACE_SAMPLE_RATIO` (`0` to `1`, default `0.1`) and
   `OBSERVABILITY_TRACE_PROPAGATE_ORIGINS` (comma-separated origins). An invalid value logs
   `trace_export_config_invalid` and traces nothing.
3. For browser spans, keep `OBSERVABILITY_BROWSER_INTAKE=true` and build `example-web` with
   `VITE_OBSERVABILITY_TRACING=true`. The API's CORS policy allows the `traceparent` header.

Known limits: limits are per isolate; browser spans are client-reported, so a signed-in user
can relay made-up spans for trace ids their own browser holds, and a trace id chosen to match
another request's trace in the same Organization shows both in a lookup; a relayed browser span
is placed on the server clock at the relay's arrival, so it starts later by the relay's one-way
network delay; API client calls that follow redirects carry no trace context, so their
downstream work starts its own trace, and the browser records no span for them; only
`@kit/api-client` calls and `trace.fetch` calls are traced; with tracing on, an
`example-web` API call that is redirected fails instead of being followed; a client attribute
named `trace_id` on a record without OTLP trace context is matched by the lookup like the
server-written link; with a receiver `maxAttributesBytes` of a few hundred bytes (default
16 KiB), a traced exception keeps the attributes scheduled application alerts read first and can
lose its trace link ([attribute truncation](../../packages/otel/README.md#attribute-truncation)).
