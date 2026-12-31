# Observability (Chemin A kit)

## Always on (default)

- **Structured logs** via `@kit/core` `createLogger` / `child({ requestId })`
- Cloudflare Workers Logs: `starter-api`, `example-api` and `mcp-example` enable them in Wrangler; JSON lines from `createLogger` are indexed there. `starter-api` also enables Cloudflare Workers traces.
- `x-request-id` + body `requestId` on API errors
- `createBetterAuth` leaves Better Auth's default `warn` threshold in place and emits fixed `library_event` severity events rather than library messages, arguments or errors: database errors can contain bound credentials. Its HTTP handler and `fetch` alias also emit fixed `handler_exception` or `server_error_response` events for failures.

Better Auth 1.7.14's router otherwise forwards non-API errors to Better Call, which logs the raw error independently of the Better Auth logger.
The factory requests propagation and converts non-API handler exceptions to an empty 500; this also converts exceptions before the router that previously propagated. API errors and returned responses retain their behavior. Diagnostic causes are intentionally lost.

This protects only this factory's Better Auth logger and HTTP handler paths. It does not sanitize direct `auth.api` callers, other App or library sinks, HTTP response bodies, Cloudflare serialization or independently constructed Better Auth instances; each remains its owner's responsibility.

## Exception capture

[`@kit/observability`](../../packages/observability/README.md) is opt-in. It does not replace
structured logs or Workers Logs: it adds one `kit.exception` OTLP/HTTP JSON log record per
handled server exception or browser error, for a telemetry backend such as a `@kit/otel` ingest.
Without configuration nothing is captured, no listener does work and no request leaves the
Worker.

Each record carries the resource `service.name` and `service.version`, then
`deployment.environment.name`, `error.type`, `kit.runtime` (`browser` or `server`),
`kit.fingerprint` (32 lowercase hex), `success=false` and, optionally, `kit.location`.
`error.type` comes from a closed taxonomy of built-in error constructors plus `NonError` and
`Opaque`. `kit.location` is a code identifier the server approves, never a path. The
fingerprint covers service, runtime, error type and location only, so it stays stable across
requests and deployments. Records never contain an error message, stack, URL, query, header,
body or user, session or Organization identifier.

The browser never holds an ingestion key. It posts `{ errorType, location? }` batches to a relay
route on its own API, behind the browser session and the origin guard. The server rejects any
other field, caps the body at 2,048 bytes and 10 reports, and attributes service, version,
environment, time and fingerprint itself. Per isolate, the exporter accepts 60 server and 60
browser records per minute, runs at most 4 exports at once with a 3-second timeout, and drops
anything beyond that. A record counts as delivered only on a confirmed acknowledgment. Failed or
unconfirmed exports, and records the receiver rejects through `partialSuccess`, are logged as a
fixed `exception_report_dropped` event and never reported as exceptions. A
failure of the relay request itself is not reported either.

### Enable it in the Example Apps

1. Issue an `otlp_` ingest key in the Organization that receives Kit telemetry, as described in
   the [`@kit/otel` adoption steps](../../packages/otel/README.md#adoption).
2. On `example-api`, set `OBSERVABILITY_OTLP_LOGS_ENDPOINT` (the full URL ending in `/v1/logs`,
   HTTPS) and the `OBSERVABILITY_OTLP_KEY` secret. Handled `5xx` responses are then exported,
   including the scrubbed `5xx` that Better Auth answers after handling its own exception
   (`Opaque`, location `api.auth`). Setting only one of the two, a key that is not an `otlp_`
   ingest key, or an endpoint without the `/v1/logs` path logs `exception_export_config_invalid`
   and exports nothing.
3. For browser errors, also set `OBSERVABILITY_BROWSER_INTAKE=true` on `example-api` and build
   `example-web` with `VITE_OBSERVABILITY_CAPTURE=true`. The relay answers `404` until both API
   settings are present, and the browser then stops sending for that page.

Responses, request IDs and browser default error handling are unchanged. Known limits: the
relay accepts reports only from signed-in, non-impersonating sessions; relayed browser records
use the API's version, because the server does not trust a version claimed by the browser;
limits are per isolate, not global.

## Request tracing

Opt-in request traces correlate a browser request, its Worker handler and its explicit database
and outbound calls under one W3C trace id, linked to captured exceptions. Contract, cost
controls, activation and known limits: [request tracing](request-tracing.md).

## Starter Worker configuration

[`apps/starter-api/wrangler.toml`](../../apps/starter-api/wrangler.toml) has only the top-level environment. It enables observability, Workers Logs and Workers traces explicitly, and sets `redact_query_string = true`.

Wrangler inherits `[observability]` as a whole. A named environment without its own block uses the top-level block unchanged. A named environment with `[env.<name>.observability]` replaces the entire block, including `logs`, `traces` and `redact_query_string`; Wrangler does not merge fields.

When adding a named environment to a Product copied from the starter, repeat the complete block in that environment. For example, for `staging`:

```toml
[env.staging.observability]
enabled = true
redact_query_string = true

[env.staging.observability.logs]
enabled = true

[env.staging.observability.traces]
enabled = true
```

Products may set `head_sampling_rate` (0–1) for logs and traces separately. `example-api` repeats its logs configuration under `[env.production.observability]`; `mcp-example` has no named environments. Static `example-web` has no Worker observability block.

Keep `redact_query_string = true` in every deployed observability block that enables traces. This setting removes query strings from request URLs in Cloudflare logs and traces. It does not redact URL paths, headers, cookies, bodies, application log messages or custom span attributes.

For Products using Kit password-reset emails, links sent before the Kit moved reset tokens from paths to queries can still expose a path token. Wait for those links to expire before enabling traces (one reset-token lifetime, one hour by default).

## Verify D1 placement

1. Identify the production D1 primary location, for example from a baseline D1 read span with
   `served_by_primary = true`. A D1 creation location hint is not proof of the primary's location.
   In the Product API's Wrangler config, set `[env.production.placement]` `region` (or
   `[placement]` if deploying the top-level config) to the supported `provider:region` nearest
   that primary. A [placement hint](https://developers.cloudflare.com/workers/configuration/placement/#specify-a-cloud-region)
   targets a nearby Cloudflare data center; it does not move D1 or pin the Worker to an exact colo.
2. After the change goes live, send an authorized request that makes a representative read
   against the production D1 binding. Open the read span in [Workers traces](https://developers.cloudflare.com/workers/observability/traces/).
   Check that `cloudflare.d1.response.served_by_primary` is `true` and
   `cloudflare.d1.response.served_by_colo` matches the known primary colo. Compare it with
   `cloudflare.colo` on the invocation span: the D1 value alone says where the query ran,
   not where the Worker ran.
3. If the exact colo is missing, record it as unverified. With `served_by_primary = true`, the
   [documented `cloudflare.d1.response.served_by_region`](https://developers.cloudflare.com/workers/observability/traces/spans-and-attributes/#d1)
   can corroborate the primary region, not exact colocation. Compare D1 span durations on
   equivalent reads before and after to measure latency; SQL execution time excludes network
   time. Do not rely on the `cf-placement` header.

## Production alerts

The [dedicated alerts Worker](./architecture/adr/0028-production-alerts-heartbeat.md) evaluates
Cloudflare Analytics every 15 minutes when the Product enables its Cron Trigger. It is separate
from the monitored API, application Notifications and [Deploy verify](./deploy-verify.md). It
does not call target Workers or bind to a database. An external monitor detects missing
successful evaluations even when the Worker cannot report its own failure.

| Signal                 | Default trigger per target                                                                                                                                                                                                                           |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Worker HTTP errors     | At least 5 invocation responses with HTTP status 500–599, including normal returns of 503. The invocation outcome is not the HTTP status.                                                                                                            |
| D1 overload or reset   | At least one retained Worker log containing a [documented D1 overload or reset](https://developers.cloudflare.com/d1/observability/debug-d1/#list-of-d1_errors), including the CPU and memory reset messages.                                        |
| Expensive D1 statement | At least 100,000 rows read **or** 250 ms on average per statement in [D1 query analytics](https://developers.cloudflare.com/d1/observability/find-expensive-queries/). The two maxima are checked separately and can come from different statements. |

The default window is 20 minutes, ending two minutes before the scheduled UTC time, even if the
Worker starts late. The GitHub adapter uses its actual start time and only reads telemetry.
In the Worker, multiple breaches produce one Slack post; no breach produces no post. A failed
source does not suppress a confirmed breach from another read, but any failed read or
unconfirmed Slack post fails the evaluation. Alerts and application errors omit account and
database IDs, secrets, SQL, request URLs, log messages and raw provider responses.

### Configure the Product

1. In `config/product/production-alerts.json`, declare the production Worker names and database
   IDs. The names and IDs below are fixtures; keep the account ID and credentials out of the
   file. Both the Worker and GitHub use this one source of targets and thresholds.

   ```json
   {
     "targets": {
       "workers": [{ "name": "example-api-production", "label": "API" }],
       "databases": [{ "id": "00000000-0000-0000-0000-000000000001", "label": "Primary database" }]
     },
     "thresholds": {
       "http5xx": 5,
       "d1RowsRead": 100000,
       "d1DurationMs": 250,
       "windowMinutes": 20
     }
   }
   ```

   Each target list must contain one to five distinct resources; use the actual deployed Worker
   script name (including any environment suffix). Labels are short, non-sensitive Slack labels,
   unique within a list: 1–40 ASCII letters, digits, spaces or hyphens, beginning with a letter.
   Omit `thresholds` or any of its keys to use the defaults. Values are integers: `windowMinutes`
   20–60, `http5xx` 1–1,000,000, `d1RowsRead` 1–JavaScript's maximum safe integer, and
   `d1DurationMs` 1–60,000.
2. Enroll a separate Product-owned `apps/<product>-alerts/` workspace with App tests, typecheck,
   coverage and its own App-root Wrangler configuration. Point `main` at a local entry file:

   ```ts
   import { scheduled as runScheduled } from '@kit/production-alerts'

   const scheduled: typeof runScheduled = (controller, env) => runScheduled(controller, env)
   export default { scheduled }
   ```

   Do not depend on a Kit App. Do not configure HTTP routes, `workers.dev`, previews or app
   bindings; set `workers_dev = false`, `preview_urls = false`, and keep outbound traces off.
   Declare `SLACK_CHANNEL_BUGS_ALERT` as the non-production channel ID for commissioning.
   Set `[triggers] crons = []` initially; the commissioned schedule is `["*/15 * * * *"]` (UTC).
3. Use the Product's CI-gated build/deploy command, not the monitored App's deploy. From the
   repository root, read the binding value with the Kit validator and stop on failure:

   ```sh
   config=$(bun --no-env-file --config=config/kit/bunfig.gates.toml --no-install \
     scripts/kit/production-alerts-config.ts) || exit 1
   ```

   Pass `--var "PRODUCTION_ALERTS_CONFIG:$config"` as one argument to the installed Wrangler
   `deploy` command for this App, together with the Product's usual config, environment and
   version tag options. In CI, use `--dry-run` to bundle without deploying. Do not paste the JSON
   into Wrangler config or store it as a secret. The helper validates the checked-in file; it
   does not need runtime credentials.
4. Provision the following secrets on **this Worker** for the selected Deployment. Do not
   paste values into diagnostic output, source files, command arguments or public evidence.
   - `PRODUCTION_ALERTS_CF_ACCOUNT_ID`, `PRODUCTION_ALERTS_CF_TOKEN`: one account and a
     dedicated read-only Analytics token. `Account Analytics Read` is the documented grant
     for D1. Qualify Workers Logs SQL with the same token; [Workers Metadata Read-Only](https://developers.cloudflare.com/workers/authorization/workers/)
     is documented for observability, but the [SQL API prerequisites](https://developers.cloudflare.com/analytics/sql-api/get-started/#prerequisites)
     do not specify a universal grant or plan for this dataset. Do not grant Observability Write,
     Workers Editor, D1 write or general deploy access.
   - `SLACK_FLINT_BOT_TOKEN`: for live Worker runs only; `chat:write` and access to the configured channel, no read scopes.
   - `PRODUCTION_ALERTS_HEARTBEAT_URL`: HTTPS ingestion restricted to one monitor; some services
     also allow start, fail or log pings via this URL. Do not use a project-wide key or management
     URL. Keep the whole URL, including its path, out of logs and outbound traces.

5. Configure the external monitor outside Cloudflare and GitHub. Give it the same UTC Cron
   schedule, five minutes of grace, no missed-period tolerance and a notification channel
   independent of Cloudflare, GitHub and this Slack bot.

### Qualify and switch writers

1. **Qualify.** Confirm the provider reads below with the read-only token. In a separate test
   check, omit one ping between two on-time pings. The independent channel must report the
   miss by the next scheduled tick, including the service's polling and notification delay.
   Measure from the omitted UTC slot to receipt on the independent channel, not from the
   last ping or the opening of the provider incident.
   For a [last-receipt timer](https://healthchecks.io/docs/configuring_checks/#simple-schedules),
   the observed overdue time is `last receipt + period + grace + detection delay`.
   Passing the next-tick test does not make that timer UTC-aligned as required by D2; see
   [go-silex/unkillable-kit#489](https://github.com/go-silex/unkillable-kit/issues/489).
2. **Commission.** Use the intended monitor with no earlier pings and no other sender.
   Before enabling Cron with the non-production Slack destination, record the
   first expected UTC tick and its five-minute grace deadline. Allow for [Cron propagation](https://developers.cloudflare.com/workers/configuration/cron-triggers/#2-update-configuration).
   Confirm that the monitor is `up` from the receipt for **that first tick** by the deadline.
   A later ping, or only an HTTP success, does not pass enrollment. If the deadline is missed,
   do not switch to this Worker. If a Product still inherits scheduled GitHub runs, leave
   the legacy sender in place or restore it if it was already disabled. Observe two
   consecutive successful evaluations and monitor receipts. Stop Cron with the monitor still
   armed, allow for disable propagation, and verify an alert from the first observed missed
   tick by its next scheduled tick. Restore Cron and verify recovery.
   For each expected tick, correlate both Cloudflare invocation reads below with the external
   monitor's state and receipt evidence. Attribute a receipt only when the controlled run
   rules out other pings, including late arrivals from earlier ticks. If the receipt cannot
   be attributed, commissioning is unverified; do not switch to this Worker.
3. **Switch.** After commissioning, if the Product still inherits the legacy schedule, switch
   **before** inheriting its removal: set the effective legacy `PRODUCTION_ALERTS_ENABLED` to
   `false` (deleting a repository variable can expose an organization default of `true`) and
   verify all pending, queued or running legacy workflow runs and jobs are terminal.
   Then switch the Worker's Slack destination to production. Keep Cron and the monitor in place.
   Verify the first production receipts and Slack posting using controlled evidence; a heartbeat
   does not verify the Slack destination. Do not replay old scheduled runs. On a Product still
   carrying the legacy schedule, stop and drain production Worker writes before re-enabling
   the legacy sender during a pre-retirement rollback.
4. **Retire.** The Kit removed the GitHub schedule after live verification, in a separate
   change. Inheriting that change does not enroll a Worker. A Product that still relies on
   the legacy sender will lose production alerts unless its Worker is in service before
   it upgrades. Do not restore scheduled GitHub runs as an automatic fallback.

### Upgrade from scheduled GitHub alerts

If you still rely on the scheduled GitHub workflow, do not upgrade directly to the release
that removes it. If your inherited version predates the dedicated Worker, first take the
`unkillable-kit/v0.27.3` pin, which has both the Worker Package and the old sender.
At such a version, `kit-upgrade` follows `upstream/main` and has no `--ref` option. On a clean
Product upgrade branch that already shares the Kit history, fetch and verify the exact
intermediate commit:

```sh
git fetch upstream refs/tags/unkillable-kit/v0.27.3 &&
  tip=$(git rev-parse --verify 'FETCH_HEAD^{commit}') &&
  test "$tip" = c1a25ffd5b0c7e3590a5ef34d08a4693ae836bfc
```

Stop if any command fails. Use that `$tip` in the
[manual Kit merge procedure](./product-consumer-contract.md#pulling-kit-upgrades) instead of
`upstream/main`: apply its credential-pin and ignored-file preflights, start the merge with
`git -c rerere.enabled=false merge --no-ff --no-commit --no-overwrite-ignore "$tip"` (also pass
`-X no-renames` if you declare omitted Kit Apps), and record `$tip` as `upstreamCommit` in
`config/product/inheritance.json`. Follow the same procedure for omissions, the Product lockfile
and `LICENSE`, validation, review and release. Do not repoint `upstream/main`.

With the Worker Package available, [configure](#configure-the-product) and
[commission the Worker and switch writers](#qualify-and-switch-writers). Only after the
Worker is in service and the legacy writer is drained should you inherit the removal.
Keep the effective legacy `PRODUCTION_ALERTS_ENABLED` permanently `false` or unset after
the handoff; ensure no organization default sets it to `true`. GitHub allows
[reruns at the original commit and ref for up to 30 days](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs).
Removing the trigger does not rewrite those runs. When GitHub evaluates the old job's
[`if` with the effective configuration variables](https://docs.github.com/en/actions/reference/workflows-and-actions/contexts#vars-context),
it still checks the legacy gate, not the qualification gate. Do not replay old runs.

### Run a manual qualification

After confirming the inherited **Production alerts** workflow is dispatch-only, set the
effective `PRODUCTION_ALERTS_QUALIFICATION_ENABLED` to `true` and dispatch it on the default
branch. This variable gates only the new manual job and does not control the Worker. Provide
separate, read-only qualification credentials as Actions secrets (`PRODUCTION_ALERTS_CF_ACCOUNT_ID`
and `PRODUCTION_ALERTS_CF_TOKEN`). The dry run reads telemetry with no live input, Slack
credentials, Slack post or heartbeat.

### Disable production alerts

After retirement, remove the Worker's Cron Trigger through the Product's normal release
path (`[triggers] crons = []`). Allow disable propagation and confirm that no new
invocations start and all in-flight invocations have ended. For an intentional pause,
coordinate silencing the external monitor so it does not page on the planned gap;
re-arm it and verify recovery on resumption. Set `PRODUCTION_ALERTS_QUALIFICATION_ENABLED`
to `false` to disable manual GitHub qualification separately. Leave the legacy gate off.

### Qualify the provider reads

Use the intended account, plan and dedicated read-only token. Run the checks privately against
known retained telemetry; do not generate an outage or include any raw response in a public
record. A successful empty SQL response does not qualify a signal.

1. **Worker HTTP status.** Inspect `logs.workersLogs` with
   [dataset and attribute discovery](https://developers.cloudflare.com/analytics/sql-api/datasets/#discover-datasets).
   In a bounded window, compare the SQL results with an independent record of known 2xx
   and returned 5xx from the target Worker. Confirm SQL `logType` is `cf-worker-event`
   and use the numeric flat key `attributes['$workers.event.response.status']`.
   [Query Builder](https://developers.cloudflare.com/workers/observability/query-builder/#example-composing-a-query)
   documents the status key and [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/#invocation-logs)
   documents the invocation marker; neither documents their exact SQL mapping.
   Bound numeric status comparisons can return no rows. Use literal status bounds and confirm a
   2xx-only control window counts zero 5xx responses. Discover the `requestId` column with SQL
   introspection and verify its values on opt-in; `attributes['$metadata.requestId']` may be null.
   [SQL aggregate `DISTINCT`](https://developers.cloudflare.com/analytics/sql-api/sql-reference/functions/#distinct-aggregates)
   is not supported on adaptively sampled datasets other than Workers Analytics Engine.
   On an unsampled Workers Logs result, group the same 5xx filter by `requestId` with `COUNT(*)`
   and confirm a maximum of one row per request. Match each group to a separately confirmed
   5xx. Run the evaluator's [per-Worker 5xx query](../../packages/production-alerts/src/workers.ts)
   over that same window and compare its total with the independent record. Mark the count-once
   check unverified for a sampled or truncated result, a missing ID or a mismatch.
2. **D1 overload or reset.** Confirm the grouped `message` filter counts a retained D1
   overload or reset when previous evidence is available. If there is none, mark that live
   signal unverified; local fixtures cover the documented signatures. D1 metrics do not
   record requests that fail before SQL starts.
3. **D1 query analytics.** Observe when a known executed statement appears in `events.d1Queries`
   for the target database. Measure ingestion lag and increase `thresholds.windowMinutes`
   when it requires more overlap. A statement that never appears is unverified, not cheap or absent.
4. **Cron invocations.** Use the [read-only Analytics token](https://developers.cloudflare.com/analytics/graphql-api/getting-started/authentication/api-token-auth/)
   and [GraphQL schema discovery](https://developers.cloudflare.com/analytics/graphql-api/features/discovery/introspection/)
   to check both [invocation datasets](https://developers.cloudflare.com/data-localization/metadata-boundary/graphql-datasets/).
   Read `scheduledDatetime`, `scriptName` and `status` from `workersInvocationsScheduled`;
   a new Worker can appear as `__unknown__` on its first ticks
   ([qualification](https://github.com/go-silex/unkillable-kit/issues/490)).
   Do not assign an unnamed row to the Worker by time alone.
   In [`workersInvocationsAdaptive`](https://developers.cloudflare.com/analytics/graphql-api/tutorials/querying-workers-metrics/),
   filter by the deployed `scriptName`, select Cron invocations (`eventType: "cron"`),
   and read `status` by `datetimeMinute` and `scriptVersion` with `avg.sampleInterval`
   for every returned group.
   The [runtime waits](https://developers.cloudflare.com/workers/runtime-apis/handlers/scheduled/#methods)
   for the promise returned by the App's `scheduled` handler.
   For an invocation identified as running the Kit handler, `success` implies the heartbeat
   endpoint returned `2xx` because [`postHeartbeat`](../../packages/production-alerts/src/index.ts)
   rejects any non-`2xx`. A `2xx` does not prove a recorded receipt or slot attribution:
   some providers [return `200` for ignored pings](https://healthchecks.io/docs/http_api/#success-uuid).

If Workers Logs SQL returns 403 or does not expose a compatible schema, leave the monitor
disabled until qualified. For an independent, read-only HTTP check, operators can configure a
[zone analytics query](https://developers.cloudflare.com/analytics/graphql-api/tutorials/end-customer-analytics/)
on `httpRequestsAdaptiveGroups` with `Zone Analytics Read`, filtering
`edgeResponseStatus` to 500–599 and `clientRequestHTTPHost` to the Worker's custom host. This
counts edge responses, not Worker invocations, and cannot diagnose D1 overload or resets.
The evaluator does not silently substitute this weaker signal.

### Cost and known limits

- Each run uses two grouped Workers Logs queries and two small D1 analytics queries per
  configured database (12 Cloudflare requests maximum, no application or binding requests)
  and at most one Slack call. The SQL API's rate, scan and dataset limits vary. The Worker
  sends one empty HTTPS `POST` only after a complete success (including a clean result with
  no breaches), with no redirects or retries. It yields to the event loop, checks its observable
  clock against the five-minute deadline, and stops waiting when that budget expires. Timeout,
  failure and non-`2xx` are failed invocations. Dry runs and evaluation errors never send a heartbeat.
- The monitor detects missing completion signals, not every missed telemetry record. It does
  not backfill, identify the cause of an outage or assign delayed receipts to exact slots.
  The Worker's clock can lag between I/O events, so the send check is not a hard wall-clock
  guarantee. Stopping cannot retract a ping already in flight; a late receipt can hide a miss.
  A slow external provider or channel can exceed the qualified reporting bound.
- Even a low-volume [`workersInvocationsAdaptive` query can be sampled](https://developers.cloudflare.com/analytics/graphql-api/sampling/).
  Its rows can be absent and `sum.requests` can be extrapolated; neither that dataset nor
  `workersInvocationsScheduled` alone proves a missed tick, and the adaptive count is not
  an exact invocation count.
- GitHub uses runner minutes only for enabled manual qualifications, not on a recurring
  schedule. The Worker can repeat a breach from overlapping windows. There is no stored
  cursor, cooldown or delivery retry.
- Logs can be sampled, truncated or absent, and catch paths can hide a D1 error. The HTTP
  signal requires Workers Logs and invocation logs; full head sampling provides the most
  coverage. Requests rejected before the Worker, and logs outside its retention, are not seen.
- D1 analytics are separately sampled and can lag. A known executed statement can be absent
  from a window; sampling, ingestion and filtering can each cause that. Averages can hide
  outliers, and an overload can precede the early-warning post. SQL duration is not time spent
  connecting to or waiting for D1. This monitor does not claim uptime or outage prevention.

### Incident grouping policy (opt-in)

`@kit/production-alerts` also exports a pure incident policy for application errors. The
provider alerts Worker, the CLI and their Slack posts do not use it; the opt-in
[scheduled application alerts](#scheduled-application-alerts-opt-in) do, and no Product
configuration enables them. A caller supplies the previous `IncidentBook` and one measured
window; `advanceIncidents` returns the next book, the transitions and a report. Storing the
book and delivering notifications stay with the caller.

```ts
import { advanceIncidents, EMPTY_INCIDENT_BOOK, readIncidentPolicy } from '@kit/production-alerts'

const policy = readIncidentPolicy({ http5xx: { count: 5, rateBps: 500, minInvocations: 20 } })
const step = advanceIncidents(EMPTY_INCIDENT_BOOK, window, policy, now.toISOString())
// Persist step.book; deliver step.transitions where notify is true, keyed by transition id.
```

- **Window:** a half-open UTC window, at most `maxWindowMs` long and ending no later than `now`,
  with one `ScopeMeasurement` per Organization, service and environment and the window's
  `kit.exception` occurrences. Counters are exact on `complete` data and lower bounds on
  `partial` data; `missing` is never zero. HTTP 5xx and execution failures are both subsets
  of invocations and may overlap.
- **Incidents:** one per Organization, service, environment and signal: `http5xx`,
  `failures` or one `kit.fingerprint`. An exception incident counts each occurrence once
  across overlapping windows, with first and last observation, error types, runtimes and the
  earliest and newest releases (`service.version`). Decisions carry only validated tokens,
  counts and timestamps; invalid occurrences and measurements are dropped and counted.
- **Rules:** a counter breaches at `count`, or at `rateBps` of invocations on complete data with
  at least `minInvocations`. On partial data only the count can breach; a rate is never
  inferred from sampled logs. A fingerprint recurs at `exceptions.minOccurrences` in one
  window. Defaults: `5` responses or `500` basis points over at least `20` invocations for each
  counter, and `2` occurrences.
- **Evidence:** each signal reads `breach`, `healthy`, `no-traffic`, `low-traffic`, `partial`
  or `missing`. Exception health needs complete exception coverage and measured invocations in
  the same scope. Only `healthy` counts towards recovery.
- **Transitions:** `opened`, `continued`, `recovered` and `reopened`. `continued` updates state
  and has `notify: false`; the others notify once per episode, with a stable `id`. Recovery
  needs `recoveryMs` (default 30 minutes) of contiguous time covered by healthy windows that
  start after the last breach ends. Time measured without traffic or in breach is cut from
  that coverage; missing and partial windows add nothing. A gap or a quiet period therefore
  restarts the wait.
- **Reopening:** a new breach window on a resolved incident reopens it and increments its
  episode, unless the healthy windows already applied confirm a full recovery period after
  that breach ends. Such a late window updates the counts only. A reopening is admitted like
  a new incident and needs a free open slot.
- **Replays:** each incident keeps the windows applied to it while they can be replayed. A
  window with the same start and end, or a breach window inside applied ones, returns no
  transition and counts nothing twice, in any order. A window starting more than
  `maxLatenessMs` (default 24 hours) before `now` is reported as stale, and windows ending
  before that horizon are dropped, so every applied window sees all evidence that overlaps it.
  The horizon depends only on `now`, so one scope's windows never age out another's.
  `maxLatenessMs` must cover `recoveryMs` plus `maxWindowMs`, so recovery evidence is never
  dropped before it confirms.
- **Retention:** a resolved incident is kept until the lateness horizon passes `replayUntil`,
  the end of its latest breach window or window that counted exception occurrences, even
  when the window limit has already dropped that window. Any window overlapping that evidence
  then starts before the horizon and is stale, so a replay is always recognised and an
  occurrence is never counted twice. Healthy windows alone keep nothing. `now` must not
  decrease between steps on the same book. On a stale window the book is returned unchanged;
  `report.capacity` already leaves out incidents the horizon has expired.
- **Limits:** at most `maxIncidents` (500) open incidents and `maxIncidentsPerScope` (50) per
  scope; at most `maxRetainedIncidents` (2000) incidents in the book and `maxRetainedPerScope`
  (200) per scope, open or resolved. A new incident needs all four; a reopening already holds
  its place and needs an open slot. Openings and reopenings are admitted round-robin across
  scopes, most frequent first. Each refused one appears in `report.overflow` for its scope,
  with `droppedIncidents`, `droppedReopenings`, `droppedOccurrences` and the `limits` that
  refused it. `report.capacity` gives usage after every step, in total and per scope with
  incidents, beside the limits, so a caller can tell saturation from restored capacity.
  `report.evidence` lists the counters of each measured scope and every incident; other
  fingerprints are summed per scope in `report.untracked`. `groupExceptions` applies the same
  partitioning to one window with a per-scope group limit.

Known limits of the policy:

- The first window applied to a time range wins. A partial window followed by a complete one
  for the same range is skipped for that range: counts can be low and recovery later, never
  doubled or earlier.
- Each incident keeps at most 288 applied windows, one every 5 minutes over the default
  lateness. Beyond that, the oldest are dropped and the incident's `floor` rises past them:
  later windows starting before the floor are ignored for that incident.
- An open incident stays open while its data is missing; `lastEvidenceAt` shows how long. A
  resolved incident is removed once the horizon passes its `replayUntil`; a late breach after
  that opens a new incident even if a recovery already followed it.
- A full book refuses new incidents, reported in `report.overflow`, until retained windows age
  out at the lateness horizon. A refused reopening leaves its incident resolved; the breach
  window is kept, so only a later breach window can reopen it.
- Recovery is decided on the windows applied so far. Regular overlapping windows leave each
  window's own minutes covered by no other window, so a missing window blocks recovery until
  it arrives. With irregular, broader windows, a no-traffic window that arrives after recovery
  was confirmed does not withdraw it. A late breach window that a confirmed recovery already
  follows notifies nothing.
- Recurrence counts only received occurrences: a sampled exception stream can delay a breach
  and never proves health.

**Proof:** `bun run test:production-alerts` exercises the no-install CLI. Package tests cover
the evaluator and scheduled heartbeat against controlled provider responses, and the incident
policy against synthetic windows. In the Kit, `kit:outer-proof` exercises a separate synthetic Product App with all Kit Apps absent. That command is named by `kit_only` and is absent from a Product. None of these proofs
qualifies a live account, dataset, Cron schedule, Slack destination or external channel.

### Incident diagnosis (opt-in)

`@kit/observability/diagnose` suggests a likely cause and, when the evidence supports it, a
code location for one grouped `kit.exception` incident. It is server-only, advisory and off by
default: nothing calls it, no Product configuration enables it, and no model, gateway or
credential is provisioned. It calls [`@kit/infer`](../../packages/infer/README.md) once per
diagnosis ([ADR-0029](architecture/adr/0029-inference-connector-ai-gateway.md)).

```ts
import { createIncidentDiagnoser } from '@kit/observability/diagnose'

const diagnoser = createIncidentDiagnoser({
  binding: env.AI,
  infer: { gatewayId: 'kit-gateway', profiles: [{ name: 'diagnose', collectLog: false }] },
  profile: 'diagnose',
  maxOutputTokens: 300,
  maxCalls: 20,
  maxTotalTokens: 50_000,
  sources: [
    {
      orgId,
      service: 'example-api',
      environment: 'production',
      release: versionTag,
      candidates: [{ location: 'api.auth', runtime: 'server' }],
    },
  ],
})
// Deliver step.transitions first; the diagnosis never sits on the notification path.
const { scope, fingerprint, exceptions } = incident
if (fingerprint && exceptions) {
  ctx.waitUntil(diagnoser.diagnose({ scope, fingerprint, ...exceptions }))
}
```

- **Input:** an `ExceptionGroup` from `groupExceptions`, or an exception incident's scope,
  fingerprint and `exceptions` evidence. Only declared fields are read and revalidated; any
  other property is ignored. A malformed or empty group, or a release it did not see, returns
  `no-evidence` without a call.
- **Evidence:** one Organization, service, environment and release (the newest kept release by
  default, or `{ release }`). The prompt carries the service, environment, release, counts,
  first and last observation of that release only, the error type and the runtime (both fixed
  by the fingerprint). It never carries group-wide totals, the Organization id, the fingerprint, a message, a stack, source code, a path, user data or
  free-form telemetry, and the caller cannot add instructions.
- **Locations:** `sources` is the server-owned allowlist of `kit.location` identifiers per
  Organization, service, environment and release. A candidate is offered only when the group
  fingerprint recomputes from it, its runtime and one of the group's error types; otherwise the
  model receives no candidate. The answer's location must be one of the offered candidates.
  Browser records carry the version the API attributes, never one the browser claims, so list
  browser candidates under the browser service and the API's release.
- **Profile and bounds:** the profile must be configured with `collectLog: false`; any other
  profile is refused when the diagnoser is created. Each diagnoser makes at most `maxCalls`
  calls and spends at most `maxTotalTokens` reported tokens. Each call sends `maxOutputTokens`
  as `max_tokens` and reserves the prompt length, a framing margin and that cap before calling;
  a refused reservation returns `budget-refused` (`local`) without a call. A failed call keeps
  its reservation charged. The connector never retries.
- **Output:** the model answers one JSON object of closed values only: `cause`
  (`browser-compatibility` for a browser group only, `configuration`, `dependency-failure`,
  `release-change`, `resource-limit`, `unexpected-input`), `confidence` (`low`, `medium`,
  `high`), `check` (`compare-releases`, `correlate-rollout`, `inspect-location` with a location
  only, `reproduce-error-type`) and `location`. The server words the hypothesis statement and
  the verification step itself from evidence tokens, so no model-written text, path, link or
  command reaches the caller. Anything else, or reported tokens above the reservation, returns
  `rejected`. A valid answer returns `diagnosed` with `advisory: true`; nothing is executed,
  fetched or applied.
- **Failures:** HTTP 429 returns `budget-refused` (`gateway`); other connector failures return
  `unavailable` with the `InferError` code. `diagnose` never rejects and logs nothing.

Known limits: bounds are per diagnoser, not global; the gateway route owns the global budget.
The token reservation relies on the route honouring `max_tokens`: a route that ignores it can
overspend one call, which is charged, rejected, and refuses later calls.
A hypothesis is a generic starting point to verify, not a finding: the model only picks a cause
from a closed list.

**Proof:** `packages/observability/src/diagnose.test.ts` runs real `groupExceptions` and
`advanceIncidents` output through the actual `@kit/infer` connector against a local synthetic
binding: opt-out, local and gateway budget refusal, no evidence, malformed output, upstream
failure and a valid answer. No model, gateway or live credential is involved.

### Release regression comparison

`compareReleases` from `@kit/production-alerts` is an opt-in, pure comparison that tells whether a
release change coincides with worse error rates or latency. Nothing calls it by default: the Worker,
its thresholds, Slack posts and incident handling are unchanged. A caller supplies aggregates it
already trusts for one Organization, service and environment:

- **Samples:** half-open UTC buckets with invocations, HTTP 5xx, failed executions and mean wall
  time, plus the observed `coverage` fraction (0–1). `null` means not collected; it is never read as
  zero. A failed execution need not return a 5xx and a 5xx is never added to the failures, so the
  two rates are judged independently. A bucket with no invocations has a `null` wall time.
- **Releases:** a baseline window served only by one release and a later, non-overlapping candidate
  window served only by another. Attribution comes from the server's record of release transitions
  (`from`, `to`, `startedAt`, `completedAt`), in which exactly one transition, from the baseline to
  the candidate release, lies between the windows. Alternatively, every bucket with invocations is
  tagged with exactly one release (an empty list marks a bucket without invocations). A window that
  touches a transition, an inconsistent transition record, a sample that crosses a window edge or
  carries another release, overlapping samples, samples from another scope, and inconsistent counts
  make the result `invalid` with a typed reason. Timing alone never identifies a release.
- **Thresholds:** `minInvocations` (500) and `minCoverage` (0.9) apply per window and measurement.
  A measurement regresses only when the candidate is worse than the baseline by at least both the
  absolute and the relative threshold: 1 point and 50% for each error rate, 100 ms and 25% for mean
  wall time. `regressionThresholds` fills omitted values and rejects invalid ones. Decisions use
  exact decimal arithmetic on each number as written, so a change equal to a threshold meets it
  whatever the number of buckets; reported values and changes are rounded numbers. Coverage is
  weighted by elapsed time: 90% coverage means 90% of the window was observed, not necessarily 90%
  of its requests.

Rates and latency are weighted by invocations, so quiet buckets cannot dominate. Each of the three
measurements is `regressed`, `stable`, `improved` or `insufficient` (with `volume` or `coverage`) and
reports both releases' invocations, coverage and value, and the change. A zero baseline has no
relative change; it regresses on the absolute threshold alone and cannot improve. The overall
`status` is `regression` when any measurement regressed, `clean` only when all three had enough
evidence and none regressed, and `inconclusive` otherwise. A rollback is the same comparison with
the restored release as candidate: an `improved` measurement on thin or partial evidence remains
`inconclusive`, never a clean recovery.

A `regression` is technical evidence for incident evaluation, not a diagnosis. Correlation is not
causation: traffic mix, a dependency, a configuration change or a data migration landing near the
rollout produce the same signal. Confirm the cause before acting on it. A `clean` result covers only
these three averages over the compared windows; it does not exclude tail latency, a single failing
route, errors that are neither 5xx nor failed executions, or effects that appear later. The
comparison accepts at most 2,000 samples and 100 transitions. Package tests exercise synthetic time
series only; no live dataset is qualified.

### Scheduled application alerts (opt-in)

`@kit/production-alerts/application` composes the OTLP store, the incident policy and the
release comparison into one Cron evaluation that posts to Slack. It alerts on application errors
even when availability probes stay healthy, and never reads raw request logs. It is a separate
subpath: the dedicated provider alerts Worker keeps no database binding, the same heartbeat and the
same sparse CLI checkout ([ADR-0028](architecture/adr/0028-production-alerts-heartbeat.md)).
Nothing runs by default. `example-api` calls `scheduledApplicationAlerts` on its existing
`*/5 * * * *` Cron, which returns at once until `APPLICATION_ALERTS_CONFIG` is set; the Kit adds
no target, schedule or Slack destination.

**Inputs.** Each evaluation reads, per configured target and bound to its Organization, service
and `deployment.environment.name`:

- `kit.exception` log records with `success=false`: `kit.fingerprint`, `error.type`,
  `kit.runtime` and `service.version`. Message, body and other attributes are never read. A
  record with an invalid token is ignored, and its window's exceptions become partial.
- OTLP metric points, one per metric per aligned 5-minute UTC window, timestamped at the window
  end: delta sums `cloudflare.worker.invocations`, `cloudflare.worker.http_5xx` and
  `cloudflare.worker.failures` that start at the window start, and gauges
  `cloudflare.worker.coverage` (observed fraction, 0–1) and `cloudflare.worker.wall_ms` (mean wall
  time). Points of other shapes are rejected and make their window `partial`; a rejected
  positive counter still shows its release. Points of several releases in one window are added;
  two different values for the same metric, window and release make the window missing, and so
  do more errors than invocations for a release and totals beyond the safe-integer range. Every
  release with any point (except a coverage point without a release) must report its own
  invocations and coverage, either per release or without a release; with positive invocations
  it must also report its own `http_5xx` and `failures` points; every release with traffic or
  errors must have no `service.version` or a release token; otherwise the window is `partial`.
  Releases are told apart by their exact label and never merged. Error counts include only
  releases that reported their own invocations, so partial counts are lower bounds. Incidents
  and release comparisons use this same verdict.
  A release is seen in a window when any of its points, accepted or rejected, carries positive
  invocations, HTTP 5xx or failures; a seen release is never dropped, whatever the window's
  state. The seen releases are exact only for a fully covered window where every release
  reports its invocations and coverage, without rejected points or traffic under a missing or
  non-token `service.version`; only an exact window without a seen release is quiet. A window
  showing a release foreign to a zone, or cut by the read limit or by receiver losses, always
  ends it. The latest
  change is read back from the newest window: the candidate (only the new release), an optional
  overlap of several windows (only the previous and new releases), then the baseline (only the
  previous release). Only complete windows of the candidate and baseline are compared. Without
  a unique previous release, with an inexact window between two zones, or with a window cut by
  the read limit or by receiver losses after the candidate, nothing is compared; a quiet window
  names no release, so it never bridges an inexact one. Incident and saturation alerts never
  depend on this comparison.
- Receiver loss markers (`otel_metric_losses`,
  [ADR-0030 D7](architecture/adr/0030-otel-otlp-ingestion.md#d7--opt-in-metric-loss-markers)):
  a window in which the ingest rejected points of one of these five metrics for the target, or
  points of any scope of its Organization, is `partial` and counts as cut by the read limit,
  since its lost points may belong to any release. A catch-up batch over the receiver cap that
  stores one release and drops another therefore never feeds a comparison or a recovery. Nor
  does any window up to one hour and one bucket after the latest receipt of a point of the
  Organization stored by a receiver that does not record losses (history before the set, a
  rollback, an older version still serving), nor any window holding such a point of the target:
  for up to an hour plus twice `regressionWindowMinutes` afterwards no comparison reaches back
  across it. The hour is the tolerated exporter clock lead; an older receiver dropping every
  point of a window stamped further ahead leaves no trace. Markers, that receipt and points are
  read in one D1 batch, from one snapshot.

A window without coverage or invocations, or with coverage `0`, is a coverage gap (`missing`),
never zero traffic. Coverage `1` with `0` invocations is no traffic. Coverage below `1` or a
missing counter of a release with traffic is `partial`: counts are lower bounds that can open an
incident but never prove health. Exceptions are complete only on complete series data, without
a rejected `kit.exception` record in the window, for a target that declares its
exception stream `complete` (the default); declare `partial` when an exporter can drop records.
Release regression evidence uses the points' `service.version`, never logs: the latest release
change within twice `regressionWindowMinutes` is compared with `compareReleases`, and a
`regression` is posted once per release pair.

**Configuration** (`APPLICATION_ALERTS_CONFIG`, server-side JSON, validated before any read):

```json
{
  "evaluator": "example",
  "targets": [
    {
      "orgId": "org_example",
      "service": "example-api",
      "environment": "staging",
      "application": "Example App",
      "environmentLabel": "staging",
      "exceptions": "complete"
    }
  ],
  "incidents": {
    "http5xx": { "count": 5, "rateBps": 500, "minInvocations": 20 }
  },
  "regression": {},
  "regressionWindowMinutes": 60,
  "ingestionDelayMinutes": 2,
  "maxCatchUpWindows": 12,
  "maxOccurrencesPerWindow": 200,
  "deliveryRetentionDays": 7
}
```

`incidents` takes the [incident policy](#incident-grouping-policy-opt-in) fields with smaller
defaults: 5-minute windows (fixed), 2 hours of lateness (at most 6), 10 open and 20 retained
incidents per scope and at most 5 releases per incident. The book-wide limits default to the
per-scope limits times the number of targets and may not be lower, so one Organization's
incidents never take another's capacity. The configuration is refused when the retained book at
the lateness horizon could exceed the state row budget, or when the lateness is not at least two
windows longer than `ingestionDelayMinutes`. Lowering limits on an evaluator whose stored book
no longer fits them fails every tick with that explanation until the limits are restored or a
new `evaluator` name is used. Omit `regression` to disable release comparison.
`application` and `environmentLabel` are display labels from this configuration: letters,
digits, spaces and `.` `'` `(` `)` `-` only, so no Slack markup, mention or link can appear.
Set `APPLICATION_ALERTS_SLACK_TOKEN` (secret) and `APPLICATION_ALERTS_SLACK_CHANNEL` (`C…` or
`G…`); `APPLICATION_ALERTS_DRY_RUN=true` evaluates without writing or sending
(`runApplicationAlerts` returns the rendered messages; the Cron handler discards them). The clock
is the Cron event's `scheduledTime`; each tick evaluates the closed windows since the previous
one, at most `maxCatchUpWindows`, never one past the lateness horizon.

Change `targets` while the evaluator is up to date. If the set of scopes changed and the tick would
skip windows, the evaluation fails before writing or sending anything, and so does every later
tick until an operator intervenes. The order of the targets and their labels do not count as a
change, nor does a first evaluation. A dry run is not refused: it reports `skippedWindows`.

**Migration.** Sync the opt-in `application_alerts` schema set (`0042_application_alerts.sql`)
with `--modules core,audit,otel,otel_metric_losses,application_alerts` and apply it before
setting the configuration. It adds `application_alert_state` (one row per evaluator) and
`application_alert_deliveries` (one receipt per message). The evaluation also needs the `otel`
set and the `otel_metric_losses` set (`0043_otel_metric_losses.sql`) it reads: without the
latter every tick fails. With it applied, the `@kit/otel` ingest on the same database records its
losses without a code change; schedule `purgeExpiredMetricLosses` next to `purgeExpiredTelemetry`.

**Messages** (French) name the application and environment labels, the Organization, service and
environment tokens, counts, UTC windows and, for exceptions, the fingerprint, error types,
runtimes and releases; a regression lists the regressed measurements. Telemetry text never
appears. Exporter tokens (error types, fingerprints, releases) are shown as inline code, so Slack
formats none of them. One message per scope and tick groups its `opened`, `reopened` and
`recovered` transitions: at most 10, 3 releases each, and at most 3,500 characters; the rest are
counted.

**Degraded monitoring.** When incident limits refuse an opening or a reopening in a scope
(`report.overflow`), that scope's state, kept beside the book and not in an incident slot,
posts once per episode:

> ⚠️ Monitoring dégradé — limite d'incidents atteinte sur {application} {environnement}. Certaines
> nouvelles erreurs ne génèrent plus d'alertes individuelles.

While it lasts, individual alerts for new errors in that scope **can be missing**. One recovery
message follows only after an evaluation whose windows were all complete for the scope, series
and exceptions alike, with no refusal and with every open and retained limit (scope and total)
below its maximum. Silence, gaps, partial data and skipped or stale windows never recover it, so a
target that declares `exceptions: "partial"` stays degraded until it is reconfigured. A later
refusal starts a new episode. Removing a target from the configuration drops its incidents and
monitoring state at the next evaluated window; adding it back after that starts a new episode.

**Single writer and delivery.** One state row per `evaluator` holds the incident book, the last
`now` (which never decreases, even for a delayed tick) and the end of the last evaluated window.
A tick commits the new state with a compare-and-set on its version and, in the same D1 batch,
inserts one `sending` receipt per message, keyed by its transitions or episode. A concurrent tick
loses the compare-and-set and writes and sends nothing; a duplicate tick finds no new window.
Only then is each message posted once and its receipt marked:

- `confirmed`: Slack answered `ok: true`;
- `refused`: Slack answered without posting (`ok: false`, a redirect or another 4xx);
- `ambiguous`: no definite answer (network error, timeout, 5xx, unreadable body, or `ok: false`
  with `internal_error`, `fatal_error` or `service_unavailable`). The message may have been
  posted.

Nothing is retried or replayed: Cron is a trigger, not a durable owner
([ADR-0018](architecture/adr/0018-durable-execution-ownership.md)). A receipt still `sending`
20 minutes (wall clock) after it was reserved becomes `ambiguous`; an outcome its sender observes
later still replaces that mark. A receipt that breaks a size check fails the whole tick instead of
being skipped. A refused or ambiguous delivery fails the Cron invocation with a fixed message;
read `application_alert_deliveries` and decide by hand. Delivery is at most once per receipt, not
exactly once.

**Structured decisions.** `decideApplicationAlerts(db, configText, { now, checkpoint })` returns the
same decisions as data, for a Worker that applies its own incident and delivery policy. It shares
the evaluation above and takes the same configuration (`evaluator` and `deliveryRetentionDays` are
validated but have no effect). It only runs the telemetry reads: no Slack setting, request, write or
`application_alerts` table is needed, even on first use. Nothing in the Kit calls it.

- `checkpoint` is the state to persist: the incident book, the evaluated cursor, the last `now` and
  the state of each scope, where `degraded` marks degraded monitoring. It is plain JSON; pass it
  back unmodified on the next call, or `null` to start empty. An `idle` result (no new window)
  returns it unchanged, so a target removed meanwhile leaves it with the next evaluated window. A
  malformed checkpoint or clock is refused before any read; never replace a refused checkpoint
  with `null`, which would announce open incidents again. When lowered limits refuse it, restore
  them: another `evaluator` name changes nothing here.
- `transitions` holds every incident transition with its evidence, including `continued` ones
  (`notify: false`). The matching incident, with its exception evidence, is in `checkpoint.book`.
- `decisions` holds what the scheduled evaluator would post, with the same `id` per message:
  `incidents` (its `transitionIds`), `monitoring-degraded`, `monitoring-restored` and `regression`
  (its `comparison`). Deliver each `id` once per checkpoint history: a regression `id` comes back
  when the same release change happens again, and the scheduled evaluator then skips it while its
  receipt is retained.
- `windows` lists the evaluated windows and `coverage` what each target proved in each of them: at
  most 10 targets × `maxCatchUpWindows`. `skippedWindows` counts the ones left out, between the
  previous `evaluatedUntil` and the first evaluated window.

To take over from a scheduled evaluator, copy its records only once it can no longer write or send:

1. Unset `APPLICATION_ALERTS_CONFIG` and check that the change is live, so that no new evaluation
   can start. Asking for the change is not enough.
2. Wait 20 minutes from the last moment an evaluation could still start. An invocation already
   running can commit and send until then; it is the bound after which the evaluator itself holds
   that a `sending` receipt has no live sender.
3. Then copy together its `application_alert_state` row (`now_ms` → `nowMs`, `evaluated_until` →
   `evaluatedUntil`, `book_json` → `book`, `scopes_json` → `scopes`) and every `id` of its
   `application_alert_deliveries` rows, whatever their status. Record those ids as already handled:
   the checkpoint does not remember them, and a returning regression would be sent again.
4. Only then start the new caller. No alert is sent meanwhile; its first call catches up at most
   `maxCatchUpWindows` (12 by default, one hour) and counts older windows in `skippedWindows`.

One result covers every configured Organization: filter by `scope` before showing it to one of them.
The caller owns persistence and must be the **single writer** of its checkpoint. In one transaction,
store the new checkpoint only if the previous one is still current (a version compare-and-set) and
record the deliveries to make, keyed by decision `id`; deliver only after that commit. A caller that
loses the comparison discards its result. Delivering before the commit can repeat a message;
committing without recording the deliveries can lose one. The checkpoint can live in another
database than the telemetry; its book stays within the 1.4 MB budget below. An evaluator that still
posts to Slack on the same telemetry reports the same incidents a second time.

**Costs and limits.** At most 10 targets. Per evaluating tick: two state statements, one batch of
six bounded reads per target (720 points and 720 loss markers for the evaluated windows, newest
first, and as many for the history; the Organization's latest untracked write;
`maxOccurrencesPerWindow` × windows records); a cut read leaves only its windows incomplete.
One commit batch and one update per message, with at most three messages per target (incidents,
monitoring, regression). A batch counts as one query against the
[per-invocation limit](https://developers.cloudflare.com/d1/platform/limits/), so that is at
most 3 + 4 × targets D1 queries and 3 × targets Slack calls: 43 and 30 for 10 targets. The
per-invocation D1 query limit is shared with the other work of the same Cron:
`example-api` runs notification maintenance first, so the alerts fail before maintenance does.
Workers Free allows 50 queries, which maintenance alone approaches with about 24 Organizations;
run the evaluation on Workers Paid. A tick without a new window makes two queries. The state row
is capped at 1.4 MB, which the configuration check enforces. Receipts of every evaluator older
than `deliveryRetentionDays` are deleted, 200 per tick. Nothing is written per request. Reads use
the `(org_id, event_name, observed_at)` and `(org_id, metric_name, recorded_at)` indexes and the
partial `(org_id, received_at) WHERE loss_tracked = 0` index, then
filter service and environment, so rows read grow with the Organization's other services. Run the
evaluation on exactly one Worker per database: two writers on one evaluator only alternate. The
known limits of the [incident policy](#incident-grouping-policy-opt-in) apply; a tick delayed past
the lateness horizon skips the windows it can no longer evaluate and reports them in
`skippedWindows`.

**Rollback.** Unset `APPLICATION_ALERTS_CONFIG`: the next tick does nothing. The tables can stay;
setting the configuration again resumes from the stored state, or start fresh with a new
`evaluator` name; the retired evaluator's receipts still age out. Dropping the tables needs a new
Product migration; the Kit migration is never edited.

**Proof.** Package tests run the evaluation on a migrated local SQLite database with synthetic
points, records and Slack: alert and recovery, dry run, duplicate and concurrent ticks, refusal,
ambiguous and stranded sends, missing, zero-coverage and partial telemetry, separate
Organizations and their capacity, degraded monitoring (exact warning, persistence, recovery,
recurrence, skipped windows, partial exceptions, removed targets, independent scopes), burst
digests within the receipt limit, release regressions and receiver loss markers (scope,
Organization-wide marker, read limit). An `example-api` test captures a synthetic server error
through `@kit/observability` and the `@kit/otel` ingest while `/health` answers `200`, then
alerts and recovers; another drops a second release's window at the ingest cap and compares
nothing, while the same sequence without it reports the regression. The structured decisions and
checkpoint are compared with the scheduled and dry-run evaluations step by step, on a binding that
refuses writes and any read of the evaluator's own tables. No live account, Cron or
Slack channel is qualified.

## Product options (env-guarded — not shipped by the kit)

Status `option produit` in [`stack.md`](./standards/stack.md) § I: the kit ships no SDK, dependency or wiring for these.

| Need                     | Tool                  | Notes                               |
| ------------------------ | --------------------- | ----------------------------------- |
| Error tracking           | Sentry (or GlitchTip) | Wire SDK only when `SENTRY_DSN` set |
| Aggregated logs + uptime | Better Stack          | Prod optional                       |
| Product analytics        | PostHog               | Only if real product events         |

Web analytics (Plausible) is deferred: opt-in hub, no phone-home default; an env-gated snippet is allowed only if a public SPA enters the hub. See the [stack standard](./standards/stack.md) for deferred choices.

**Do not** enable Sentry + PostHog + a web-analytics Session Replay together without reason.

## Example (commented — do not paste secrets)

```ts
// if (env.SENTRY_DSN) {
//   // init Sentry Workers SDK with release + requestId tag
// }
```

## Local

- `console` JSON is enough for `wrangler dev`
- Worker email = `EMAIL_TRANSPORT=log` (console, redacted). Mailpit is Node `@kit/email/server` only — not the wrangler inbox
