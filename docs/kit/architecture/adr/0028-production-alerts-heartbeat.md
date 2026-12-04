---
title: 'ADR-0028 — Production alerts run on a dedicated Cron Worker watched externally'
status: proposed
normative: false
date: 2026-12-04
axial: false
related:
  - docs/kit/architecture/adr/0001-primary-axis-packages-compose-apps.md
  - docs/kit/architecture/adr/0018-durable-execution-ownership.md
  - docs/kit/architecture/adr/0024-root-single-quality-gate.md
  - docs/kit/architecture/adr/0027-product-omits-kit-apps.md
  - docs/kit/observability.md
  - 'go-silex/unkillable-kit#466'
summary: 'Dedicated production alerts Worker with an external per-slot heartbeat'
---

# ADR-0028 — Production alerts run on a dedicated Cron Worker watched externally

## Context

The inherited GitHub workflow posts production alerts only on `schedule`; a manual dispatch is a dry run.
The [corrected observation](https://github.com/go-silex/unkillable-kit/issues/466#issuecomment-7408007809)
puts the first Kit tick about 15 hours after registration, without establishing the cause.
The evaluator polls a rolling window with no cursor; silence cannot distinguish a clean result from a missed evaluation.
[go-silex/unkillable-kit#449](https://github.com/go-silex/unkillable-kit/issues/449) requires
configuration-only opt-in, without Product code or committed secrets.

## Proposed decision

### D1 — Product owns the deployment; Kit supplies the entry point

Opt in by adding a Product-owned `apps/<product>-alerts/` workspace with deployment and Root enrollment configuration,
not a copy of Kit source. Its Wrangler `main` points to the documented scheduled entry point in a new
`@kit/production-alerts` Package. The Kit supplies reusable composition checks so the App follows
[ADR-0024 D2](./0024-root-single-quality-gate.md#d2--enrollment) with declarative files, not empty test or typecheck scripts.
Product CI dry-builds the actual deployment configuration. The Worker is deployed separately from the monitored API,
through the Product's normal CI-gated release path.

The existing `config/product/production-alerts.json` remains the only source for targets and thresholds.
Kit wiring passes the validated JSON to the Worker as a non-secret binding during the build/deploy command; the CLI reads the same file.
The Product declares the Slack channel and one production Cron Trigger, `*/15 * * * *` (UTC); inheriting the Kit does not install it.
The Worker has no HTTP handler, routes, `workers.dev` or previews, and no application or database bindings.
Qualification uses a non-production Slack destination.

Move the existing Web-API evaluator to the Package in the same change that adds its second adapter.
Keep one evaluator interface (config, credentials, time, fetch and dry-run mode; a result with checked targets,
signals, post outcome and errors). The CLI owns file I/O and GitHub reporting; the Worker adapter owns
the scheduled invocation and heartbeat. A synthetic `apps/example-alerts` Kit App exercises the Package,
not production credentials or scheduling. It is not a copy source or a deployment dependency: enroll it as omittable
with the proofs required by [ADR-0027](./0027-product-omits-kit-apps.md), and build the actual Worker from a
frozen Product fixture with every Kit App omitted and no zero-edit exception.

### D2 — A heartbeat attests one completed evaluation

Use the [Cron event's scheduled UTC time](https://developers.cloudflare.com/workers/runtime-apis/handlers/scheduled/)
as the time input to the Worker evaluator. The existing two-minute ingestion delay and window length apply to that time.
A delayed invocation therefore checks its own window, not a newer window also checked by another invocation.
The CLI continues to use its actual start time. A skipped slot has no invocation to evaluate it.

After all configured reads and any required Slack post succeed, send one empty HTTPS `POST` to the Product's
monitor-specific secret URL. No redirects, no payload and no retry. Budget the ping's eight-second timeout
inside the first five minutes of the scheduled slot; an attempt that cannot finish on time fails rather
than sending a late ping that could satisfy a later slot. A timeout, network error or non-`2xx` fails the
invocation with a fixed, sanitized diagnostic. No ping follows an exception, any evaluator error
(even if it posted a confirmed breach from another read), or a dry run. A complete, timely run with no
breaches does ping. Verify the service actually receives it: HTTP success alone does not prove a receipt.

The Product chooses a service **outside Cloudflare and GitHub** and configures the same 15-minute UTC Cron schedule,
with no tolerated misses. The grace must be shorter than the cadence; this Kit profile sets it to **five minutes**.
An absent completion becomes overdue five minutes after its scheduled slot (20 minutes after the preceding nominal slot).
Qualify that the service reports it **before the following slot**, including provider polling and notification delay,
through a channel independent of Cloudflare, GitHub and the monitored Slack bot. One down incident can cover extended
silence. A sliding timer keyed only to the last arrival does not establish this bound. A
[standard Cron monitor](https://healthchecks.io/docs/monitoring_cron_jobs/#grace-time) supports the timed check;
the Product must verify receipt, arming and the live notification channel. The Worker holds no slot registry
and the ping has no slot identifier.

### D3 — Narrow runtime credentials

Provision these secrets only on the dedicated Worker, per Deployment; the manual GitHub dry run retains its separate qualification credentials and never receives the heartbeat URL.

| Worker secret                                                               | Scope                                                                                                                                                                                                                                                    |
| --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PRODUCTION_ALERTS_CF_TOKEN` (+ `PRODUCTION_ALERTS_CF_ACCOUNT_ID` selector) | Dedicated read-only Analytics token for one Cloudflare account. Scope reads further where supported. No write scope, deployment token or database binding.                                                                                               |
| `SLACK_FLINT_BOT_TOKEN`                                                     | Only the required Slack posting scope and channel access. The channel ID is configuration, not authority to manage the workspace. Do not share deployment credentials or add Slack read scopes.                                                          |
| `PRODUCTION_ALERTS_HEARTBEAT_URL`                                           | Bearer URL for recording **success on one monitor**, not for editing its schedule, reading its history or muting alerts. Never commit or log it, including in error paths or outbound traces; send no Analytics or Slack credentials or telemetry to it. |

Qualify both Workers Logs SQL and D1 queries as in [Observability](../../observability.md#qualify-the-provider-reads).
If either read cannot be qualified, do not enable.

### D4 — Qualify, switch writers, then retire GitHub scheduling

1. **Qualify.** Ship the Worker and its opt-in wiring before deleting `schedule`. In a test check on the external service,
   omit one expected ping between two on-time pings. Verify the independent channel reports the miss before the next slot,
   not just an eventual dashboard status change. Run the candidate Worker with qualified telemetry, a non-production Slack
   destination and its intended monitor. Observe two consecutive successful Cron evaluations and their receipts. Stop Cron
   with the monitor still armed and verify the external alert from the first observed missing slot. Allow for
   [Cron propagation](https://developers.cloudflare.com/workers/configuration/cron-triggers/#2-update-configuration)
   when identifying that slot. Restore Cron and verify recovery. The live proof follows the implementation merge.
2. **Switch.** Verify that the Worker is running and its intended monitor is armed. Some services arm at the first receipt:
   use an operator-timed commissioning check and the candidate's real evaluations to arm it while the old sender is
   still configured. Missing the commissioning deadline means failed activation. Set the effective legacy
   `PRODUCTION_ALERTS_ENABLED` to `false` and verify all already queued or running legacy jobs are terminal; then switch
   the Worker's Slack destination to production. Keep Cron and the armed monitor in place throughout. Verify the first
   production receipts and Slack posting with controlled evidence. Do not replay old scheduled runs. If rolling
   back before retirement, stop and drain the Worker's production writes before re-enabling the old sender.
   There is only one production Slack writer; repeat posts from overlapping telemetry windows are unchanged.
3. **Retire.** After live proof, remove `schedule` in a separate Kit change. Existing consumers coordinate their own
   handoff before inheriting that removal; a Kit upgrade is not enrollment. Keep default-branch `workflow_dispatch`
   as a dry run with no live input, Slack post or heartbeat. It can be re-enabled for qualification once the inherited
   workflow is dispatch-only. Do not restore scheduled runs as an automatic fallback.

## Alternatives rejected

| Alternative                                                   | Why rejected                                                                                                                                                                         |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| External scheduler dispatches a live GitHub workflow          | GitHub admission, queue and runner remain on the execution path. The scheduler would need an Actions-write credential and a separately authorized live input.                        |
| Attach Cron to the monitored API                              | Couples the monitor to the target's rollout and gives the API credentials it does not need.                                                                                          |
| Copy or depend on a Kit App                                   | A copy forks the adapter and violates configuration-only opt-in. A dependency on the example breaks when the Product omits it. Direct composition from the Package requires neither. |
| Use Workers logs, GitHub or a last-ping timer as the watchdog | A correlated outage or an isolated miss followed by a success could still look healthy.                                                                                              |

## Consequences and limits

- Opted-in Products operate one more Worker and qualify an independent heartbeat service and notification route. Silence detects missing completion evidence; it does not diagnose whether Cron, Analytics, Slack, the network or secret configuration failed. A failure of the independent service or channel is outside the bound.
- No telemetry backfill, persistent cursor, replay, deduplication of Slack messages, new thresholds, sampling change or expansion of telemetry sources. A heartbeat is evidence about an evaluation, not proof of complete telemetry or uptime.
- This is not a durable execution. Cron triggers a bounded attempt, never owns it; the heartbeat records completion and reports missing slots, never wakes, retries or resumes an evaluation. No new durable owner under [ADR-0018](./0018-durable-execution-ownership.md).
