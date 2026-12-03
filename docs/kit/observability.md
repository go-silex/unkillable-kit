# Observability (Chemin A kit)

## Always on (default)

- **Structured logs** via `@kit/core` `createLogger` / `child({ requestId })`
- Cloudflare Workers Logs: `starter-api`, `example-api` and `mcp-example` enable them in Wrangler; JSON lines from `createLogger` are indexed there. `starter-api` also enables Cloudflare Workers traces.
- `x-request-id` + body `requestId` on API errors
- `createBetterAuth` leaves Better Auth's default `warn` threshold in place and emits fixed `library_event` severity events rather than library messages, arguments or errors: database errors can contain bound credentials. Its HTTP handler and `fetch` alias also emit fixed `handler_exception` or `server_error_response` events for failures.

Better Auth 1.7.14's router otherwise forwards non-API errors to Better Call, which logs the raw error independently of the Better Auth logger.
The factory requests propagation and converts non-API handler exceptions to an empty 500; this also converts exceptions before the router that previously propagated. API errors and returned responses retain their behavior. Diagnostic causes are intentionally lost.

This protects only this factory's Better Auth logger and HTTP handler paths. It does not sanitize direct `auth.api` callers, other App or library sinks, HTTP response bodies, Cloudflare serialization or independently constructed Better Auth instances; each remains its owner's responsibility.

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

The inherited **Production alerts** workflow polls Cloudflare Analytics every 15 minutes on the
default branch. It runs outside the Production Deployment: it makes no request to a target
Worker or database and works even when either is unavailable. It is separate from application
Notifications and from [Deploy verify](./deploy-verify.md), which checks the served version.

| Signal                 | Default trigger per target                                                                                                                                                                                                                           |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Worker HTTP errors     | At least 5 invocation responses with HTTP status 500–599, including normal returns of 503. The invocation outcome is not the HTTP status.                                                                                                            |
| D1 overload or reset   | At least one retained Worker log containing a [documented D1 overload or reset](https://developers.cloudflare.com/d1/observability/debug-d1/#list-of-d1_errors), including the CPU and memory reset messages.                                        |
| Expensive D1 statement | At least 100,000 rows read **or** 250 ms on average per statement in [D1 query analytics](https://developers.cloudflare.com/d1/observability/find-expensive-queries/). The two maxima are checked separately and can come from different statements. |

The default window is 20 minutes, ending two minutes before the check starts to allow some
ingestion lag. Multiple breaches produce one Slack post, and no breach produces no post.
Data-source failures or a failed Slack post make the GitHub run fail. A failed source does not
suppress a known breach from another read. The run and post do not print Cloudflare account or
database IDs, tokens, SQL statements, request URLs, log messages or raw API responses.

### Adopt in a Product

1. Inherit the Kit update. On the Product's default branch, add
   `config/product/production-alerts.json` with the production Worker names and database IDs.
   The names and IDs below are fixtures; keep the account ID and credentials out of the file.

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
2. Set repository secrets `PRODUCTION_ALERTS_CF_ACCOUNT_ID` and `PRODUCTION_ALERTS_CF_TOKEN`.
   Restrict the dedicated token to the one Cloudflare account; `Account Analytics Read` is the
   documented grant for D1 query analytics. Qualify Workers Logs SQL dataset access with the
   same token. Cloudflare documents [Workers Metadata Read-Only](https://developers.cloudflare.com/workers/authorization/workers/)
   for observability data; scope it to the selected Workers if the SQL dataset accepts that
   role. Cloudflare's [SQL API prerequisites](https://developers.cloudflare.com/analytics/sql-api/get-started/#prerequisites)
   allow additional product-specific grants but do not specify an exact universal grant or plan
   for `logs.workersLogs`. Do not grant Workers Observability Write, Workers Editor, D1 write,
   or a general deployment token, even if a read is refused.
3. Configure the same Slack bot secret and channel variable as
   [Deploy verify](./deploy-verify.md#slack-alert): `SLACK_FLINT_BOT_TOKEN` (`chat:write` and
   permission to post in the channel) and `SLACK_CHANNEL_BUGS_ALERT` (channel ID, no default).
4. Qualify each dataset with the checklist below, then set the repository variable
   `PRODUCTION_ALERTS_ENABLED` to `true`. To disable alerts, set the repository variable to
   `false`. Deleting it can leave alerts enabled if the repository inherits an organization
   variable set to `true`. When the effective value is not `true`, GitHub skips the monitor job
   before allocating a runner. Once enabled, missing or invalid configuration, credentials or
   channel settings fail the run rather than disabling a signal.
5. Dispatch **Production alerts** on the default branch for a dry run. It reads the same
   sources and reports the number of matching signals but does not post to Slack. Observe the
   first scheduled run and its failure status or alert as appropriate.

### Qualify the provider reads

Use the intended account, plan and dedicated read-only token. Run the checks privately against
known retained telemetry; do not generate an outage or include any raw response in a public
record. A successful empty SQL response does not qualify a signal.

1. **Worker HTTP status.** Inspect `logs.workersLogs` with
   [dataset and attribute discovery](https://developers.cloudflare.com/analytics/sql-api/datasets/#discover-datasets).
   In a sample window with known 2xx and returned 5xx, confirm SQL `logType` is `cf-worker-event`
   and that the numeric flat key `attributes['$workers.event.response.status']` counts each
   known 5xx invocation once. [Query Builder](https://developers.cloudflare.com/workers/observability/query-builder/#example-composing-a-query)
   documents the status key and [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/#invocation-logs)
   documents the invocation marker; neither documents their exact SQL mapping.
   Live qualification found that comparing the numeric status attribute with a bound numeric
   parameter returns no rows. Use literal status bounds and confirm a 2xx-only control
   window counts zero 5xx responses.
2. **D1 overload or reset.** Confirm the grouped `message` filter counts a retained D1
   overload or reset when previous evidence is available. If there is none, mark that live
   signal unverified; local fixtures cover the documented signatures. D1 metrics do not
   record requests that fail before SQL starts.
3. **D1 query analytics.** Observe when a known executed statement appears in `events.d1Queries`
   for the target database. Measure ingestion lag and increase `thresholds.windowMinutes`
   when it requires more overlap. A statement that never appears is unverified, not cheap or absent.

If Workers Logs SQL returns 403 or does not expose a compatible schema, leave the monitor
disabled until qualified. For an independent, read-only HTTP check, operators can configure a
[zone analytics query](https://developers.cloudflare.com/analytics/graphql-api/tutorials/end-customer-analytics/)
on `httpRequestsAdaptiveGroups` with `Zone Analytics Read`, filtering
`edgeResponseStatus` to 500–599 and `clientRequestHTTPHost` to the Worker's custom host. This
counts edge responses, not Worker invocations, and cannot diagnose D1 overload or resets. The
Kit workflow does not silently substitute this weaker signal.

### Cost and known limits

- Each run uses two grouped Workers Logs queries and two small D1 analytics queries per
  configured database (12 Cloudflare requests maximum, no application or binding requests)
  and at most one Slack call. The SQL API's rate, scan and dataset limits vary. The next
  scheduled run tries again without immediate retries.
- One `ubuntu-slim` job every 15 minutes is 2,880 starts per 30 days. At one billable minute
  per job this is 2,880 minutes, or $5.76 at the [listed $0.002/minute](https://docs.github.com/en/billing/reference/actions-runner-pricing)
  for billable usage. Each additional rounded minute adds another $5.76 at that frequency.
  GitHub rounds up each job; dispatches are extra. Disabled jobs consume no monitor runner time.
- GitHub scheduling can be delayed, skipped or disabled. Overlap allows some delay, not
  unlimited catch-up; the same incident can post again on the next run. There is no stored
  history, cooldown or delivery retry.
- Logs can be sampled, truncated or absent, and catch paths can hide a D1 error. The HTTP
  signal requires Workers Logs and invocation logs; full head sampling provides the most
  coverage. Requests rejected before the Worker, and logs outside its retention, are not seen.
- D1 analytics are separately sampled and can lag. A known executed statement can be absent
  from a window; sampling, ingestion and filtering can each cause that. Averages can hide
  outliers, and an overload can precede the early-warning post. SQL duration is not time spent
  connecting to or waiting for D1. This monitor does not claim uptime or outage prevention.

**Proof:** `bun run test:production-alerts` exercises the config, HTTP and D1 triggers, and
Slack delivery against fake SQL and Slack responses. It does not qualify any actual account,
dataset entitlement, scheduled delivery or Slack channel.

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
