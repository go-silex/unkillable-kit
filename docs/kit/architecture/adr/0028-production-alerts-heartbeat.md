---
title: 'ADR-0028 — Production alerts run on a dedicated Cron Worker watched externally'
status: accepted
normative: true
date: 2026-12-04
amended: 2026-12-05
axial: false
related:
  - docs/kit/architecture/adr/0001-primary-axis-packages-compose-apps.md
  - docs/kit/architecture/adr/0018-durable-execution-ownership.md
  - docs/kit/architecture/adr/0024-root-single-quality-gate.md
  - docs/kit/architecture/adr/0027-product-omits-kit-apps.md
  - docs/kit/observability.md
  - 'go-silex/unkillable-kit#466'
supersedes_notes: >
  2026-12-04: Clarified the observable clock and wall-clock limit of D2.
  2026-12-05: Kept the legacy gate off after retirement and separated the qualification opt-in in D4.
summary: 'Dedicated production alerts Worker with bounded external heartbeat monitoring'
---

# ADR-0028 — Production alerts run on a dedicated Cron Worker watched externally

## Context

Before retirement, the inherited GitHub workflow posted production alerts only on `schedule`;
a manual dispatch was a dry run.
The [corrected observation](https://github.com/go-silex/unkillable-kit/issues/466#issuecomment-7408007809)
puts the first Kit tick about 15 hours after registration, without establishing the cause.
The evaluator polls a rolling window with no cursor; silence cannot distinguish a clean result from a missed evaluation.
[go-silex/unkillable-kit#449](https://github.com/go-silex/unkillable-kit/issues/449) requires
configuration-only opt-in, without Product code or committed secrets.

## Decision

### D1 — The Product App imports the Kit's scheduled handler

The Product creates an enrolled `apps/<product>-alerts/` workspace with its own Wrangler configuration and
a small App-local entry point that imports `scheduled` from `@kit/production-alerts` and exposes it on the default export.
Wrangler `main` points to that App-local file, so Root still inspects the shipping Worker. Choosing option (b)
relaxes the configuration-only criterion of go-silex/unkillable-kit#449: adding an entry point and Worker configuration
is required; no alerting logic is copied, no existing App source changes, and no secret is committed.
The dedicated Worker uses the Product's normal CI-gated release path, independently of the monitored API.

The existing `config/product/production-alerts.json` remains the only source for targets and thresholds.
Kit wiring passes the validated JSON to the Worker as a non-secret binding during the build/deploy command; the CLI reads the same file.
The Product declares the Slack channel and one production Cron Trigger, `*/15 * * * *` (UTC); inheriting the Kit does not install it.
The Worker has no HTTP handler, routes, `workers.dev` or previews, and no application or database bindings.
Qualification uses a non-production Slack destination.

Move the existing Web-API evaluator to the Package in the same change that adds its second adapter.
Keep one evaluator interface (config, credentials, time, fetch and dry-run mode; a result with checked targets,
signals, post outcome and errors). The CLI owns file I/O and GitHub reporting; its sparse, no-install checkout
must carry the Package evaluator sources. The Worker handler owns the scheduled invocation and heartbeat.
The synthetic `apps/example-alerts` Kit App demonstrates that composition
without production credentials or scheduling. It is not a dependency, and enters the omittable roster only with
the [ADR-0027](./0027-product-omits-kit-apps.md) proofs. A frozen Product fixture that omits every Kit App must
pass zero-edit and the full applicable Root chain, including source inventory, real App typecheck and coverage,
Product coverage enrollment and partition/receipt join, as well as a dry build of its actual Worker configuration.
The App's tests exercise its own composition; Package tests do not stand in for App coverage.

### D2 — A bounded heartbeat reports missing completions

Use the [Cron event's scheduled UTC time](https://developers.cloudflare.com/workers/runtime-apis/handlers/scheduled/)
as the time input to the Worker evaluator. The existing two-minute ingestion delay and window length apply to that time.
A delayed invocation therefore checks its own window, not a newer window also checked by another invocation.
The CLI continues to use its actual start time. A skipped slot has no invocation to evaluate it.

After all configured reads and any required Slack post succeed, yield once to the Worker's event loop.
Then use the Worker's observable clock to calculate the remaining budget until `scheduledTime + five minutes`.
If the budget is exhausted, fail without sending; otherwise send one empty HTTPS `POST` to the Product's
monitor-specific secret URL and abort the request when the remaining budget expires. No redirects, payload
or retry. A timeout, network error or non-`2xx` fails the invocation with a fixed, sanitized diagnostic.
No ping follows an exception, any evaluator error (even if it posted a confirmed breach from another read),
or a dry run. A complete, timely run with no breaches does ping. No slot identifier or Kit state is needed.

The Product chooses a service **outside Cloudflare and GitHub** and sets an expected period equal to the Worker
cadence, with grace strictly shorter. Use the same `*/15 * * * *` UTC schedule with **five minutes** of grace,
with no missed-period tolerance. With the monitor armed and its inputs and channel on time, a missing
completion becomes overdue at five minutes after the scheduled slot and is reported **by the next scheduled tick**
(within 15 minutes of the missed tick). Qualify that bound, including the service's polling and notification delay,
through a channel independent of Cloudflare, GitHub and the monitored Slack bot. A
[standard Cron monitor](https://healthchecks.io/docs/monitoring_cron_jobs/#grace-time) supports this setup.
One down incident can cover extended silence. This is a deadline for detecting missing signals, not an audit
record for every evaluation.

### D3 — Narrow runtime credentials

Provision the live credentials only on the dedicated Worker, per Deployment. The manual
GitHub dry run uses separate read-only Analytics credentials; it does not require the
Slack token or channel and never receives the heartbeat URL.

| Worker secret                                                               | Scope                                                                                                                                                                                                                              |
| --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PRODUCTION_ALERTS_CF_TOKEN` (+ `PRODUCTION_ALERTS_CF_ACCOUNT_ID` selector) | Dedicated read-only Analytics token for one Cloudflare account. Scope reads further where supported. No write scope, deployment token or database binding.                                                                         |
| `SLACK_FLINT_BOT_TOKEN`                                                     | Only the required Slack posting scope and channel access. The channel ID is configuration, not authority to manage the workspace. Do not share deployment credentials or add Slack read scopes.                                    |
| `PRODUCTION_ALERTS_HEARTBEAT_URL`                                           | Ingestion write access for one monitor, including `start`, `fail` and `log` where the provider allows them. The Worker sends success only. No project-wide key or management access. No credentials or telemetry in the ping body. |

Qualify both Workers Logs SQL and D1 queries as in [Observability](../../observability.md#qualify-the-provider-reads).
If either read cannot be qualified, do not enable.

Never commit or log the heartbeat URL. Keep outbound traces off on this Worker unless the full URL,
including its path, is proven redacted. Sanitized application messages alone do not protect trace attributes.

### D4 — Qualify, switch writers, then retire GitHub scheduling

1. **Qualify.** Ship the Worker and its opt-in wiring before deleting `schedule`. In a test check on the external service,
   omit one expected ping between two on-time pings. Verify the independent channel reports the miss by the next tick.
2. **Commission.** Run the candidate Worker with qualified telemetry, a non-production Slack destination and its
   intended monitor. A monitor may arm on its first receipt. Record the first expected UTC tick and its grace
   deadline before activation, allowing for [Cron propagation](https://developers.cloudflare.com/workers/configuration/cron-triggers/#2-update-configuration).
   Confirm the monitor is `up` from that first evaluation by the deadline, within the first period, not from a later ping.
   Missing the deadline fails enrollment: leave the old sender in place or restore it if it was already disabled.
   Observe two consecutive successful evaluations and receipts, then stop Cron with the monitor still armed and verify
   the external alert from the first observed missing tick. Allow for propagation on disable too. Restore Cron and verify
   recovery. The live proof follows the implementation merge.
3. **Switch.** Only after commissioning, set the effective legacy `PRODUCTION_ALERTS_ENABLED` to `false` and verify all
   already queued or running legacy jobs are terminal; then switch the Worker's Slack destination to production.
   Keep Cron and the armed monitor in place throughout. Verify the first production receipts and Slack posting with
   controlled evidence: a heartbeat does not check the Slack destination. Do not replay old scheduled runs.
   If rolling back before retirement, stop and drain the Worker's production writes before re-enabling the old sender.
   There is only one production Slack writer; repeat posts from overlapping telemetry windows are unchanged.
4. **Retire.** After live proof, remove `schedule` in a separate Kit change. Existing consumers coordinate their own
   handoff before inheriting that removal; a Kit upgrade is not enrollment. Keep default-branch `workflow_dispatch`
   as a dry run with no live input, Slack post or heartbeat. Opt in with
   `PRODUCTION_ALERTS_QUALIFICATION_ENABLED` once the inherited workflow is dispatch-only. Keep the effective legacy
   `PRODUCTION_ALERTS_ENABLED` off after the handoff so qualification does not re-arm historical runs.
   Do not restore scheduled runs as an automatic fallback.

## Alternatives rejected

| Alternative                                                  | Why rejected                                                                                                                                                  |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| External scheduler dispatches a live GitHub workflow         | GitHub admission, queue and runner remain on the execution path. The scheduler would need an Actions-write credential and a separately authorized live input. |
| Attach Cron to the monitored API                             | Couples the monitor to the target's rollout and gives the API credentials it does not need.                                                                   |
| Copy alerting logic or depend on a Kit App                   | A copy would fork the evaluator or handler. A dependency on the example breaks when the Product omits it. The local entry point imports only the Package.     |
| Monitor from Workers Logs, GitHub or a loose last-ping timer | A correlated outage or an isolated miss followed by a success could still look healthy.                                                                       |

## Consequences and limits

- The external alert reports missing completion evidence, not whether Cron, Analytics, Slack, the network or secret configuration failed. Failure or delay of the independent provider or its channel can exceed the reporting bound.
- The send check is not a strict wall-clock guarantee. Workers' [clock can lag between I/O events](https://developers.cloudflare.com/workers/runtime-apis/performance/#performancenow);
  yielding does not make the [timer callback's observed time](https://github.com/cloudflare/workerd/blob/v1.20261127.1/src/workerd/io/io-context.c%2B%2B#L1252-L1256)
  an atomic timestamp for dispatch. Computation or preemption can make a ping start after the wall-clock
  deadline. It still represents a completed evaluation of that tick's window, not a replay or a substitute for another tick.
- The Worker also cannot control when the provider receives or records an in-flight POST. An arrival-based
  monitor can treat a late receipt as a newer success or clear an overdue check before its next sweep.
  The Kit does not promise exact attribution or immutable miss history.
- No telemetry backfill, persistent cursor, replay, deduplication of Slack messages, new thresholds, sampling change or expansion of telemetry sources. A heartbeat is evidence about an evaluation, not proof of complete telemetry or uptime.
- This is not a durable execution. Cron triggers a bounded attempt, never owns it; the heartbeat records completion and reports missing slots, never wakes, retries or resumes an evaluation. No new durable owner under [ADR-0018](./0018-durable-execution-ownership.md).
