---
title: 'ADR-0019 — Notifications: rules, Inbox and external Delivery'
status: accepted
normative: true
date: 2026-10-22
amended: 2026-12-21
axial: false
related:
  - GLOSSARY.md
  - docs/kit/architecture/adr/0001-primary-axis-packages-compose-apps.md
  - docs/kit/architecture/adr/0003-multi-tenant-rbac-modules.md
  - docs/kit/architecture/adr/0004-email-transport-cf-default.md
  - docs/kit/architecture/adr/0007-tasks-comments-kernel.md
  - docs/kit/architecture/adr/0010-list-page-cursor-envelope.md
  - docs/kit/architecture/adr/0012-kernel-persistence-request-context.md
  - docs/kit/architecture/adr/0014-openapi-from-hono-routes.md
  - docs/kit/architecture/adr/0018-durable-execution-ownership.md
  - 'Roxabi/roxabi-boilerplate-cf#469'
  - 'Roxabi/roxabi-boilerplate-cf#470'
summary: 'Notifications: rules, Inbox, persistence and producer contracts'
supersedes_notes: >
  2026-11-21: body trimmed to decisions, rationale and limits; implementation detail now lives only in the cited code and tests. No decision changed.
  2026-12-04: Aligned Slack composition, destination routes and retry guards.
  2026-12-21: Editorial condensation; listings duplicated by current sources removed; no decision changed (go-silex/unkillable-kit#899).
---

# ADR-0019 — Notifications: rules, Inbox and external Delivery

The App composes Task and Flow producers and Delivery admission, reconciliation and execution for User/email and Slack (Users and Organization destinations), but not Organization/email. These decisions are not deployment proof.

## Context and decision

Apps need an extractible Notifications capability; the first consumers are task assignment and flow approval. Product Notification types remain in Product Apps.

The Kit supplies `@kit/notifications`: a pure registry/resolver/Channel contract, an email layout, and separate schema/repository exports. The App owns its registry and copy, source authorization, `notify`/`resolve` composition, HTTP routes, bindings and producer wiring. **Access first, then Inbox always, then external Channels.**

One stable-ID Cloudflare Workflow owns each external Delivery. Admission is bounded to 24 hours from intent creation, with retention of at least three days; only positive native evidence proves admission. Retry ambiguous admission with the same ID inside that window, never by restarting or replacing the execution. After the deadline uncertainty remains visible without automatic recreation. The Workflow owns retries and finalization; Cron only requests bounded admission or observes the owner, and no generic outbox engine dispatches Deliveries. ADR-0020 details the protocol; ADR-0021 specifies Slack installation, secrets and adapter.

## D1 — Ownership and access

The Kit owns pure registration, resolution and Channel contracts, plus separate schema and repositories; the App owns authority, registry, routes and composition. Cloudflare Workflows own complete external Delivery. Slack Channel implementation: `packages/slack/src/notifications.ts`.

`orgId` is the Organization that owns the source, not the browser's selected Organization or the sender's. Every recipient must be a real member of that active Organization. A type with `moduleId` also requires the recipient's effective Module **read** access: Deployment availability, Organization enablement and their Role–module grant. The sender's grants or support bypass never substitute.

The producer chooses explicit User ids using the action's authorization predicate, then excludes Users who cannot see the source according to its object ACL. The engine repeats membership/Module checks at admission, Inbox access and every external attempt. It does **not** re-read the source or object ACL at Inbox read or delivery: emission-time display parameters may remain visible after loss of source-only access, while the source route returns 404. Stored parameters must be suitable for that disclosure.

A User's Inbox is scoped by `orgId + subject`, without support bypass. Organization administration, including destination management, requires `manage_notifications`, with minimum role `admin`. Support reads of administration metadata may use the existing explicit, logged super_admin read bypass; no new break-glass write route is introduced. A Platform Role never becomes an implicit notification recipient.

## D2 — Registry and pure resolution contract

### Registry

Zod validates frozen, JSON-serializable display parameters at admission and consumption. No secrets, tokens, private comments, rendered HTML snapshots or arbitrary provider payloads enter stored parameters. Schemas must survive their JSON round-trip. Type changes must preserve retained rows; incompatible changes require an explicit data migration or a new type key, not an automatic legacy fallback. Missing types/renderers or corrupted parameters are configuration/data errors, never an invented authorized `on` result.

External Channels retain a declared order, but V0 executes fan-out: one Channel's failure never triggers another or suppresses Inbox. No escalation, digest or fallback chain is implemented.

### User rules

1. Denied Organization/membership/Module access returns `admitted:false`: no Notification or Delivery. For a type without a Module, `moduleReadable=true` is supplied explicitly.
2. Otherwise admit one Inbox Notification **before and independently of external rules**. No rule targets Inbox; there is no `in_app` Delivery.
3. For each declared external Channel, select the most specific matching rule **within each level**: type > category > `all`. Then apply the selected Deployment lock, else Organization lock, else first defined value in User > Organization > Deployment > type default order.
4. A User never locks. An unlocked Deployment off is a default, not a veto: an Organization may lock Slack on above it. A broad lock does not override a more specific rule at its own level; only that level's selected rule participates in the cross-level comparison.
5. **Email locked-on is invalid at every level.** Validate at write and SQL boundaries; invalid persisted rules fail closed for external Channels, never silently become on. `in_app`, unknown Channels and a rule that cannot match any declared Channel/type are rejected.

`mandatory` is **not exposed by the V0 registry or resolver**. Reserved semantics: a type-declared Channel bypasses rules only after access checks; absent address still skips. Only security or a legal/contractual obligation whose loss could harm a User or Organization qualifies, not business importance. Authentication reset, magic link and invitation emails remain outside this engine permanently, synchronous on EmailPort. A future Mandatory Channel requires its first concrete need and an additive interface change; this ADR does not force any V0 email.

### Organization destinations

A destination must still exist and match its selector, the type must opt in, and the Organization's Module must be available and enabled. The selected Deployment **locked-off** rule is a ceiling. Unlocked defaults do not veto an explicitly configured destination; locked-on cannot create a missing destination or bypass type opt-in. Organization and User rules govern Users, not collective destinations.

Collective delivery is independent of recipient count, including zero. One destination produces one Delivery, not one per User. Each configured address has one selector; several distinct destinations are allowed. A destination is not an artificial User, has no Inbox and does not borrow an administrator's Role. Slack channels may contain guests or Slack Connect members; opting in is a reviewed disclosure decision. `tasks.assigned` never opts in; flow destination copy excludes prompts, tool arguments, receipts and private source content.

## D3 — Channel, rendering and App service

### External Channel

The App resolves the address and current installation after access and rules, before `send`. Unavailable means a stored skipped Delivery, not a fourth Channel result or a false sent. Inputs stay org-scoped and provider-specific: Slack may require installation, generation, address and content without pushing those types into the core.

A Channel performs one attempt, classifies errors and returns a stable scrubbed code. It never sleeps, retries itself, creates an execution or decides a durable retry plan. `retryAfterSeconds` is finite non-negative seconds, not milliseconds or an ambiguous timestamp. ADR-0020 owns how the Workflow schedules the next failed attempt. Sent means accepted by the configured transport, not receipt or reading by a User.

Inbox is rendered server-side at read time from the App's `@kit/i18n` catalogues and the client's exact supported `Accept-Language` value. `resolveLocale` does not parse regional tags or q-values: absent, unsupported or composite values fall back to `defaultLocale`. Email and Slack render at attempt time in the App default locale. No new User locale column is introduced. Header, cache and catalogue-parity rules: [Notifications HTTP composition](../../api-contract.md#notifications-http-composition).

The type renders email subject and body. The Kit layout guarantees a rules-management link in **both text and HTML**, with App-provided brand and link copy. The URL comes from trusted App configuration, never request Host, Origin or an arbitrary parameter URL; text and attributes are escaped. EmailPort's `{to,subject,text,html?}` shape is unchanged: no List-Unsubscribe header, public unsubscribe route or one-click claim. Every V0 email can be disabled through the authenticated User rules screen. Staging allowlist, From pin and subject-prefix protections remain ([notification Delivery behavior](../../email-cf-runbook.md#notification-delivery-behavior)).

CF rate, daily and internal errors are retryable. Malformed address or payload, allowlist rejection, unverified sender and suppressed or forbidden recipient are permanent. Unknown network or outcome failures are retryable, not evidence of no effect. `{ok:false}` from an EmailPort is not sent. Classify observed provider codes at the email adapter ([`createNotificationEmailChannel`](../../../../apps/example-api/src/notifications-delivery/email-channel.ts)); do not claim EmailPort already guarantees an error taxonomy or expose exception text. Slack error mapping, the supported Block Kit subset and link-preserving truncation belong to ADR-0021. The Kit's 4,000-character text bound is stricter than Slack's provider truncation limit.

### Service factory

Implementation: `apps/example-api/src/services/notifications/service.ts`. `notify` and `resolve` are server-only: no client route, MCP tool or flows tool.

`notify` validates type, source, ids and parameters, deduplicates User ids and excludes `actorId` **only when provided**. Missing access facts fail closed. It creates an Inbox Notification for each authorized recipient, independently resolves external Channels, and adds collective destinations from Organization configuration, never from the producer. Data-access errors fail the operation; only the supplied caller owner may retry. External decisions never suppress an authorized Inbox. Atomicity applies to successful admission, not an unavailable database.

Admission atomically writes Notifications and initial Delivery intentions. An active conflict adds no row, overwrite or Delivery. After commit the App requests admission only for newly created Deliveries, with stable identities. Failed or ambiguous runtime admission does not roll back Inbox or send directly; it is reported and represented by its receipt, with bounded reconciliation under ADR-0020. Repeated `notify` does not republish prior work. Apps may batch business writes and admission atomically with live authorization; statement order and result slicing are in [Composing admission with App writes](../../../../packages/notifications/README.md#composing-admission-with-app-writes). The executor is separate; Workflow admission is post-commit; flows are best-effort.

`resolve` is idempotent and never marks read. Omitted `types` means all types of that source; omitted `userIds` means all Users **and** collective Deliveries. Provided `userIds` restricts to those Users and never resolves collective delivery. Explicit empty arrays are a no-op, not all. Notification resolution and pending Delivery skips share a batch. No caller may supply another Organization through a filter or patch.

## D4 — Producers and best-effort flow ports

Task assignments notify added assignees only after their object ACL is checked; task types do not opt into Organization destinations. Flow approvals notify eligible decision makers, including a sole owner, and opt into Organization destinations. Dogfood payloads retain only a task display title or generic approval copy, never plan prompts or private instructions.

Task source is `{kind:'task',id:taskId}`. Approval source is `{kind:'flow_approval',id:JSON.stringify([runId,taskId])}`: simultaneous approvals in one run are distinct. Cancellation resolves each approval source from the immutable Runner View, never a live plan or an ambiguous prefix query. Source links still enforce current source-route auth and ACL.

The App computes task deltas at create and update: creation adds all assignees; differences are sets without duplicates; unchanged assignments omit the field. Assignment membership alone does not prove object visibility. Existing callers without these optional additions keep their behavior.

Opening and closing callbacks run inside dedicated, stably named steps of the **caller-owned plan Workflow**, using the existing idempotent read/write step retry limit of three retries. Retry follows an actual failed callback, not a continuation or a fresh run. After owner-native exhaustion, log a scrubbed structured failure and continue the plan. No nested retry loop, custom recovery record, restart or Queue forwarding is introduced. Callback count is not exactly-once under replay. `notify`'s active uniqueness is not a permanent opening-event fence: approval opening also requires the lifecycle guard below, and task reassignment must remain possible.

These callbacks are **bounded best-effort**. Loss of a Notification or resolution is admitted. They must never approve a task, undo a D1 decision, change the run's authority, or fail the run solely because the notification callback exhausted retries. A Workflow terminated by cancellation may not execute its close callback; decision and cancellation routes therefore resolve independently, including already-decided and already-cancelled idempotent success paths. Resolution failure is reported without reversing the committed business decision. A stale Inbox or action-required notice may remain until a later legitimate resolution or retention; its link confers no authority.

### Approval opening lifecycle guard — App producer, not generic Delivery

The App `opened` callback treats the current org-scoped D1 run, its persisted task receipt and the approval decision as the lifecycle authority. Opening is eligible only if the run is still `running`, the immutable Runner View identifies that approve task, its D1 receipt is `waiting`, and there is no `approved`, `rejected` or `expired` decision row. Missing, deleted, closed or cancelled runs, non-waiting tasks and any terminal approval decision cannot authorize an opening. A failed or corrupt read is a callback failure, not an invented open state. This reads lifecycle facts for **emission**, not object ACL or content at Inbox read or external send.

Every invocation rechecks the lifecycle before notifying, and resolves instead if it has closed. After notifying, it reads the lifecycle again and resolves the exact source if it closed during admission. These operations stay inside the bounded best-effort owner step; failures retry there, starting with a fresh guard. Successful `opened → closed/resolve → replay(opened)` observes the terminal D1 lifecycle and creates no fresh active Notification or Delivery. A read or resolution failure after commit, owner exhaustion, or a later race with an already in-flight external POST remains an accepted limit: not a transaction with the decision, and not exactly-once callbacks or messages. An independent still-waiting approval in the same run remains eligible because the source and guard include `taskId`. A wake failure never erases the D1 decision, so it cannot reopen emission. Task reassignment keeps its own added-assignee event and may create a new Notification after resolution.

## D5 — Persistence and lifecycle contract

### Tables and constraints

Applied SQL in the App journal is SSoT under ADR-0012. `notificationsDrizzleSchema` is exported from `@kit/notifications/schema` and composed by the App. Catalog id/set `notifications` is opt-in by Products and **not a new governed Module that can turn Inbox off**. SQL migration numbering is independent of this ADR number and must not reuse the reserved pending tasks contract migration.

Slack owns installation, identity and credential tables, not a second destination configuration table. Changing the installation or channel creates a new destination identity; a selector change rechecks pending delivery without redirecting it. Deleting a destination must not cascade away its Delivery history; pending deliveries observe absence and skip.

A fan-out spanning several batches has per-batch, not global, atomicity.

### State transitions and idempotence

Read and resolved are independent: resolution never fabricates a read. An active duplicate preserves the original parameters and read state; a resolved Notification may be created anew, as reassignment requires. Approval opening still requires the D4 lifecycle guard. Admission uncertainty is independent of Delivery status and is not provider failure.

Collective active identity is per source, type and destination, independent of the User fan-out. Complete source resolution closes that identity even if the Delivery was already sent or failed; User-filtered resolution does not. Deleting or purging history ends the corresponding historical deduplication guarantee.

A completed provider call may race source resolution or another in-flight attempt. CAS makes the stored terminal state monotone but cannot cancel external effects. A skipped row is not forensic proof that no external message ever existed. No application lease or recovery loop is added to pretend otherwise.

### Repository and assembly surfaces

Implementation: `packages/notifications/src/repos/` and `apps/example-api/src/services/notifications/service.ts`. ADR-0020 specifies the owner admission contract.

### Retention

Defaults are positive integers `NOTIFICATIONS_RETENTION_DAYS=90` and `NOTIFICATION_DELIVERIES_RETENTION_DAYS=30` ([`runNotificationMaintenance`](../../../../apps/example-api/src/notifications-delivery/maintenance.ts)). Notifications expire from creation; terminal User and Organization Deliveries expire from `finished_at`. Cron purges bounded org-scoped batches and never retries an effect. Notification deletion cascades its User Deliveries; before expiry, pending children become skipped with `notification_expired` ([`purgeNotifications`](../../../../packages/notifications/src/repos/retention.ts)). A late owner that finds no row stops without calling the provider. Nonterminal User Deliveries, including unknown or expired admission, end with the Notification's 90-day cascade: this is retention, **not** a claim the provider failed. Nonterminal Organization Deliveries expire at their own `created_at` + 90 days; terminal ones expire at `finished_at` + 30 days. Neither uncertainty nor admission expiry retains rows forever. Purge may project a skip before deletion, but must not fabricate a provider failure or restart an owner. The same no-send-on-missing-row guard applies to a late owner.

Changing retention must preserve ADR-0020's owner and admission horizon. No purge implies cancellation of an in-flight provider call, replay deduplication forever, account deletion cleanup or GDPR export. Absent membership makes the data inaccessible immediately; a future member-removal path may add cleanup without relaxing these guards.

## D6 — HTTP interface

The exact routes and DTOs are the handlers in [`apps/example-api/src/routes/notifications/`](../../../../apps/example-api/src/routes/notifications) and [`notification-destinations.ts`](../../../../apps/example-api/src/routes/notification-destinations.ts). Endpoints are session-only. There is no client emit, resolve or redrive route, and no public unsubscribe endpoint. Authorization and projection rules those handlers must keep: [Notifications HTTP composition](../../api-contract.md#notifications-http-composition). Destination routes: [ADR-0021](./0021-slack-installations-and-notification-channel.md).

Types are catalogue metadata, never source parameters, Zod schema or renderers. `available` in effective rules reflects the access ceiling separately from the rule's boolean. Delivery administration reveals metadata only: no title, body, parameters, email, address credential or provider response. No Delivery-status surface is exposed to a User in V0.

Organization admin routes require Organization context and capability: an authenticated member or reader receives 403, another Organization receives 404. Inbox and read routes never enable a super_admin bypass. User rules are global subject-owned rows even when the UI previews the current Organization. Slack installation, channel discovery and User-link routes are specified by ADR-0021; they do not duplicate the generic destination endpoints.

### Cursors, errors and UI

Pagination is not snapshot-isolated: concurrent writes may skip or repeat items. Cursor scope is not authorization; a future key or grammar change must preserve encode-to-request closure. User rules stay global even when the UI previews an Organization. Catalogue parity must cover API and web; the existing web-only check does not prove API parity.

## D7 — Audit

Admin rule changes use `notification.rule.set` and `notification.rule.delete`, with an allowlisted selector, Channel and booleans, plus actor, target id and org or null. No email, parameters or provider text is audited. The mutation and the audit insert commit together. An unchanged upsert or an absent delete emits no invented change. Best-effort `appendAudit` alone does not satisfy atomic audit.

User rule mutations and read marks are **not audited**. Slack destination changes use `slack.destination_created`, `slack.destination_updated` and `slack.destination_deleted`, with allowlisted installation, channel and selector metadata, atomic with the configuration mutation. Slack installation, revocation and link audit is specified by ADR-0021 and shares this no-secret policy. The audit listing remains super_admin-only. Support read bypass uses the existing log contract, not a new Organization audit UI.

## D8 — Delivery guards, guarantees and required proof

The strict, server-built Workflow input is only `DeliveryRef`: `{orgId,kind:'user'|'organization',id}`. No caller-supplied address, body, actor grant, retry stage or credential is authority. Load by kind, id and org. Each attempt rechecks current Organization, membership and Module, the unresolved Notification or source receipt, rules, and destination or installation configuration before address resolution, render and send. A definitive denial or unavailability stores skipped; a lookup failure retries under the owner and never fabricates a durable denial. No source-object ACL recheck is added. Absent or terminal Deliveries stop without provider contact. Admission, native steps, `retry_not_before` and finalization are ADR-0020: D1 does not schedule retries, a checkpointed send is not repeated to repair a D1 write, and a terminated or expired identity is never recreated. Attempts count engine attempts, not provider accepts. Provider acceptance before the send checkpoint can still duplicate on retry.

The guarantee is durable at-least-once processing **after successful admission**, subject to eligibility, owner policy and retention. Ineligibility can stop a Delivery before provider contact. It is not exactly-once delivery, guaranteed provider acceptance, freedom from concurrent effects, unconditional admission after outages, or Workflow atomicity with business writes. Task write → afterMutation has a pre-notification gap; best-effort flow callbacks can lose notices or resolution. An absent D1 receipt does not prove an owner never existed. Reconciliation cannot extend the safe identity-retention horizon.

The final recheck is not atomic with an external POST: a decision or rule may change in flight. Guarantee no new attempt after a recheck **observes** denial or resolution, not the absence of an external message after the wall-clock instant of the decision. A failed resolution callback can leave a stale notice. Source routes always enforce current authority regardless.

At implementation delivery, the root gate and these targeted proofs are required:

- Pure interface: lock/specificity table, email lock rejection, Inbox independence, destination ceiling, opt-in and zero-User cases; no I/O.
- SQL/repos: concurrent active uniqueness, Notification+Delivery admission rollback, admission after resolution, independent read/resolved axes, owner/User/global scopes, cross-org composite-FK negatives, admission CAS/monotonicity, fair org-page contract and purge.
- Producers: added/removed ids, recipient ACL, optional actor exclusion, sole owner notification, closed approval replay with no fresh rows/owner refs, post-notify close race, independent approvals, failed-wake replay guard, bounded callback failure retries and reassignment after resolution.
- HTTP/security: CP-IDOR/CP-UNAUTH per resource, session-only, no Inbox bypass, metadata-only admin, unaudited User rules, atomic admin audit, exact keysets/OpenAPI and API/web catalogue parity.
- Cursor proofs: maximum-length ASCII keysets round-trip through cursor≤512; Unicode identifier keys rejected without restricting localized content; invalid newId rejected before batch write.
- Delivery/crash: repeated notify, terminal replay, lost provider receipt duplication, observed access/rule/resolution skips, no redirect after destination removal/replacement, admission ambiguity and retention boundaries; independent durable-ownership review.

## Existing seams and alternatives

- Reuse membership, Role and Module facts; reject sender or support grants as recipient authority.
- Reuse shared pagination and error shapes rather than custom collection envelopes or offset pagination.
- Use optional producer ports rather than implicit recipients or a notifications tool; callback exhaustion must not fail the business run.
- Keep schema and repositories in the capability, and SQL, routes and copy in the App. Reject a capability hub in `@kit/db` and a provider-specific pure core.
- Use a complete Delivery Workflow with stable identity and bounded admission rather than Queue publication recovery, custom leases, a one-consumer `@kit/jobs` extraction or an exactly-once provider claim.

## Consequences and non-goals

- Products compose the capability without copying auth, pagination, persistence or provider plumbing. `@kit/db` remains handle-only, and no Package imports an App.
- The registry requires deployment for new types. Frozen display parameters trade live source redaction for stable rendering; privacy depends on reviewed minimal content and source-route authorization.
- Stable Workflow admission removes the Queue-publication ambiguity without an eternal identity or an exactly-once side effect. Owner outages and bounded best-effort producers remain explicit operational limits.
- New external library inventory for Notifications is empty: reuse existing Zod, Drizzle, Hono and i18n workspaces. A security-library need in Slack is evaluated in ADR-0021, not forbidden by a zero-dependency slogan; any new dependency requires current stable registry verification and an explicit ADR reason.
- Marketing and broadcast, account-level Notifications, a mandatory implementation, realtime, escalation or digest, arbitrary outgoing webhooks, public unsubscribe, machine notification routes, an all-Organization Inbox, notification tools and automatic operator redrive are outside V0. This ADR is not deployment proof or a second Product adoption.
