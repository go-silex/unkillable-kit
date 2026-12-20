---
title: 'ADR-0028 — Production alerts run on a dedicated Cron Worker watched externally'
status: accepted
normative: true
date: 2026-12-04
amended: 2026-12-05
axial: false
summary: 'Dedicated production alerts Worker with bounded external heartbeat monitoring'
---

# ADR-0028 — Production alerts run on a dedicated Cron Worker

Silence cannot distinguish a clean window from a missed evaluation. The evaluator has no cursor.

## Decision

**D1.** The Product creates `apps/<product>-alerts/` with its own Wrangler config and an App-local entry that imports `scheduled` from `@kit/production-alerts`. Wrangler `main` points at that file. No alerting logic is copied and no secret is committed. The Worker uses the Product's CI-gated release path, independent of the monitored API. `config/product/production-alerts.json` remains the only source for targets and thresholds, passed as a non-secret binding. The Product declares the Slack channel and one production Cron `*/15 * * * *` (UTC). Inheriting the Kit does not install it. No HTTP handler, routes, `workers.dev`, previews, or application or database bindings. Qualification uses a non-production Slack destination. One evaluator interface. The CLI owns file I/O; its sparse checkout must carry the Package sources. `apps/example-alerts` demonstrates composition without production credentials and enters the omittable roster only with [ADR-0027](./0027-product-omits-kit-apps.md) proofs. Package tests do not stand in for App coverage.

**D2.** The Worker uses the Cron event's scheduled UTC time, with the existing two-minute ingestion delay. A delayed invocation checks its own window. The CLI uses its actual start time. A skipped slot has no invocation. After all reads and any required Slack post succeed, yield once, then send one empty HTTPS POST to the monitor URL if `scheduledTime + five minutes` has not passed. Abort when the budget expires. No redirects, payload or retry. Timeout, network error or non-2xx fails with a fixed sanitized diagnostic. No ping after an exception, any evaluator error, or a dry run. A complete timely run with no breaches does ping. The monitor is outside Cloudflare and GitHub, same cadence, grace strictly shorter, no missed-period tolerance. A missing completion is overdue at five minutes and reported by the next tick. Qualify that bound on a channel independent of Cloudflare, GitHub and the monitored Slack bot. This is not a wall-clock guarantee: the Worker clock can lag, and the provider may record a late POST as a newer success. A heartbeat is evidence of an evaluation, not proof of telemetry or uptime. No backfill, cursor, replay, Slack dedup, new threshold or extra source.

**D3.** Live credentials exist only on the dedicated Worker, per Deployment. The manual GitHub dry run uses separate read-only Analytics credentials and never receives the Slack token or heartbeat URL.

| Secret                                            | Scope                                                                                                  |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `PRODUCTION_ALERTS_CF_TOKEN` (+ account selector) | Read-only Analytics for one account. No write, deploy token or database binding.                       |
| `SLACK_FLINT_BOT_TOKEN`                           | Post scope and channel access only. Channel id is not workspace admin.                                 |
| `PRODUCTION_ALERTS_HEARTBEAT_URL`                 | One monitor's ingestion write. The Worker sends success only. No credentials or telemetry in the body. |

Qualify Workers Logs SQL and D1 reads as in [observability](../../../../packages/otel/README.md). If either cannot be qualified, do not enable. Never commit or log the heartbeat URL. Keep outbound traces off unless the full URL, path included, is proven redacted.

**D4.** Qualify, then switch writers, then retire GitHub scheduling. Do not restore scheduled runs as an automatic fallback.

1. Ship the Worker before deleting `schedule`. Omit one expected ping between two on-time pings and verify the independent channel reports the miss by the next tick.
2. Commission with qualified telemetry, a non-production Slack destination and the intended monitor. Record the first expected tick and grace deadline before activation. Confirm `up` from that first evaluation, not a later ping. Missing the deadline fails enrollment: leave or restore the old sender. Observe two consecutive successes, stop Cron with the monitor armed, verify the alert, restore Cron, verify recovery.
3. Only then set legacy `PRODUCTION_ALERTS_ENABLED` to false, wait until queued legacy jobs are terminal, and switch the Worker Slack destination to production. One production Slack writer. Do not replay old runs. Rollback stops and drains Worker writes before re-enabling the old sender.
4. After live proof, remove `schedule` in a separate Kit change. Consumers hand off before inheriting that removal. Keep `workflow_dispatch` as a dry run with no live input, Slack post or heartbeat. Opt in with `PRODUCTION_ALERTS_QUALIFICATION_ENABLED` once the workflow is dispatch-only. Keep the legacy flag off so qualification does not re-arm historical runs.

This is not a durable execution. Cron triggers a bounded attempt and never owns it. No new durable owner under [ADR-0018](./0018-durable-execution-ownership.md).

## Rejected

Cursor or replay inside the evaluator. Sharing the monitored API's Worker. A Cloudflare or GitHub monitor as the watcher. Automatic fallback to GitHub `schedule`.
