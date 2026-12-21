---
title: 'ADR-0032 — Tested automation instructions: immutable history, bounded trials, pinned selection'
status: accepted
normative: true
date: 2026-12-14
amended: 2026-12-21
axial: false
related:
  - docs/kit/architecture/adr/0001-primary-axis-packages-compose-apps.md
  - docs/kit/architecture/adr/0005-flows-platform-agentic-workflows.md
  - docs/kit/architecture/adr/0008-kit-schema-identity-product-compose.md
  - docs/kit/architecture/adr/0010-list-page-cursor-envelope.md
  - docs/kit/architecture/adr/0012-kernel-persistence-request-context.md
  - docs/kit/architecture/adr/0018-durable-execution-ownership.md
  - docs/kit/architecture/adr/0026-request-authorization-kit-core.md
  - docs/kit/architecture/adr/0029-inference-connector-ai-gateway.md
  - packages/db
  - packages/infer
  - 'go-silex/unkillable-kit#750'
  - 'go-silex/unkillable-kit#751'
  - 'go-silex/unkillable-kit#752'
  - 'go-silex/unkillable-kit#753'
summary: 'Tested automation instructions: immutable history, capped trials, pinned selection'
supersedes_notes: >
  2026-12-21: Editorial condensation; listings duplicated by current sources removed; no decision changed (go-silex/unkillable-kit#899).
---

# ADR-0032 — Tested automation instructions

## Status

Accepted 2026-12-14. Binding on every change that implements automation instructions.
go-silex/unkillable-kit#751 implements D1–D4 and the history module, go-silex/unkillable-kit#752
D5 and the trials module, go-silex/unkillable-kit#753 D6, D7 and the selection module
([implementation state](#implementation-state)). No route or runtime is created.

## Context

A Product runs Automations: AI-assisted work, such as drafting a summary of a record, whose prompt
the Product builds and whose output the Product uses. An Organization wants to tailor the generic
instructions an Automation follows without a Product release.

Three failures follow when each Product improvises this:

- An untested edit goes live and breaks every later run of the Automation.
- An edit or a switch changes work already admitted: a retried step reads other instructions than
  its first attempt did.
- Testing spends without bound: each entry point (UI, API, MCP tool) runs its own trial loop, or a
  trial quietly uses a larger Profile or budget than the Automation itself.

The rules that prevent them are generic: immutable history, compare-and-set, one shared daily
quota, evidence that only a real trial creates, and a choice frozen at admission. They are state
transitions over the App's D1 plus one `@kit/infer` call, with no Product domain. The Product
keeps its data, ACL, prompts and schemas, human confirmation, UI, MCP and publication.

## Decision

### D1 — Placement

The capability is a new Package, `@kit/instructions`. The first implementing change creates it
with working operations, tests and catalog SQL, never as an empty skeleton
([ADR-0005](./0005-flows-platform-agentic-workflows.md) D6).
[ADR-0001](./0001-primary-axis-packages-compose-apps.md) promotes a cross-cutting capability with
two call sites or an ADR. This record is that ADR; it claims no second deployed consumer.

| Rejected home | Why                                                                                               |
| ------------- | ------------------------------------------------------------------------------------------------- |
| `@kit/infer`  | A stateless connector without D1; every inference caller would carry this schema                  |
| `@kit/flows`  | A Product Workflow step that is not a plan run would import the plan engine (ADR-0029 D1)         |
| `@kit/db`     | No tables are declared there ([ADR-0012](./0012-kernel-persistence-request-context.md) D2)        |
| Product-local | Each Product would rebuild quota, evidence and compare-and-set, and could declare its own success |

The Package depends on `@kit/db`, `@kit/infer` and the ADR-0010 page helpers of `@kit/core` and
`@kit/types`. No Package depends on it and no App composes it at runtime; the Example API
exercises it in tests only. What each entry point holds is
[Entry points](../../../../packages/instructions/README.md#entry-points).

Operation names, refusal reasons and error codes are contract. The implementing change fixes
their exported TypeScript spelling in the Package README
[Interface](../../../../packages/instructions/README.md#interface) section without changing their
meaning.

### D2 — Scope and Automation definitions

**Scope.** Every operation takes one scope: an Organization id and an Automation key. It reads
and writes only rows of that scope. The App takes the Organization id from its authorized server
context ([ADR-0026](./0026-request-authorization-kit-core.md) D5), never from a request body. A
revision, trial or pin of another scope reads exactly as an absent one. The Kit authorizes
nothing (D8).

**Definitions.** The App declares each Automation in server code and passes the validated set,
built once by `defineInstructionAutomations`, to every operation that needs it. A `key` is 1 to
64 characters of `[a-z0-9._-]`, starting with a letter, and unique in the set. `inference` is the
Profile and server ceiling the Automation runs with: an
[ADR-0029](./0029-inference-connector-ai-gateway.md) `profile` name, and positive integers
`attempts`, `outputTokens` and `totalTokens`. `default` is the Product default: a `version` of 1
to 64 characters of `[A-Za-z0-9._-]` and its `content`. Exported spellings are the Interface
section. An invalid definition throws `DEFINITION_INVALID` when the set is built. Append, trial
and admission take the definitions and throw `AUTOMATION_UNKNOWN` for an undeclared key before
any read. Reads and resolution take none: they read only stored rows, so they keep working after
a definition changes or is removed. No operation accepts a Profile, a ceiling or default content
from its caller.

**Content.** Instructions are non-empty UTF-8 text of at most 16,384 bytes, stored as given. The
same bound applies to Product default content.

### D3 — Results and errors

An operation returns `{ ok: true, … }`, or `{ ok: false, reason }` for a refusal that normal use
can produce. Storage failures, missing bindings and programming errors throw; inside a trial, once
its id exists, a storage failure throws `TRIAL_UNCONFIRMED` (D5). The Kit never turns a database
or transport failure into a refusal, an absence or a success
([`@kit/db`](../../../../packages/db/README.md#guarded-d1-batches)).

| Reason                     | Operation               | When                                                                   |
| -------------------------- | ----------------------- | ---------------------------------------------------------------------- |
| `revision-not-found`       | read, trial, activation | No revision with that id in this scope, including one in another scope |
| `head-conflict`            | append                  | The expected head is not the current head                              |
| `content-invalid`          | append                  | Empty, larger than the bound or not valid UTF-8                        |
| `trial-quota-exhausted`    | trial                   | The Organization has used its trials for the UTC day                   |
| `revision-not-tested`      | activation              | No success evidence for that revision in this scope                    |
| `selection-conflict`       | activation              | The expected selection version is not the current one                  |
| `already-active`           | activation              | The target is already the Active revision                              |
| `default-version-conflict` | admission               | The scope holds other content under the current default version        |
| `pin-not-found`            | resolution              | No pin under that admission key in this scope                          |
| `trial-not-found`          | trial read              | No trial with that id in this scope, including one in another scope    |

Thrown Kit errors are `InstructionsError`, whose message is the code only and which carries no
cause: `DEFINITION_INVALID`, `AUTOMATION_UNKNOWN`, `INPUT_INVALID` (a malformed scope, id, key or
admission key from server code), `PROMPT_FAILED` or `TRIAL_UNCONFIRMED`, which alone carries a
field, the `trialId` (D5). When an activation fails several conditions, it reports the first in
table order, as read in its own batch just before the compare-and-set (D6), never a committed
write.

No result, refusal, error, log line or stored row carries instructions, trial input, prompt,
output or preview, except the revision and default rows that hold instructions, the revision read
and the pin resolution that return them, the bound statements of a planned append (D4) or
admission (D7), which hold content as a bind value for the App to execute and never to log, and
the preview in a successful trial's own result (D5).

**Partial failure.** Every Kit write is one D1 batch, so it commits whole or not at all: an
append, a reservation, a trial finish, an activation and an admission never leave part of their
rows, and a refused batch writes nothing. A response or transport failure is not proof of
rollback; the [known limits](#known-limits) say how a caller recovers. Only a trial spans two
batches, and its stored state is the only outcome: no trial when the reservation rolled back,
`unfinished` and charged when the finish rolled back or never ran, and the recorded outcome when
the finish committed, even if the caller saw an error (D5).

### D4 — Immutable history

Operation signatures and the revision's stored fields are the
[Interface](../../../../packages/instructions/README.md#interface) section. Listing follows the
[ADR-0010](./0010-list-page-cursor-envelope.md) page envelope and returns no content.

1. The head is the revision with the highest sequence. An empty history has no head.
2. An append commits only when its expected head is the current head, `null` for an empty history,
   in one batch whose sequence uniqueness the database enforces. Of two writers against the same
   head, one commits and the other gets `head-conflict` with nothing written. First creation
   follows the same rule.
3. A revision never changes. No operation edits, deletes, reorders or renumbers one. The same
   content appended twice makes two revisions.
4. An append never activates, never changes the Active revision and never carries trial evidence.
   A new revision is untested, even when its content equals a tested one.
5. A default copy records the content and version of the definition's current Product default.
   The App passes no content for it. The copy is an ordinary revision, untested until tried.
6. **Precondition.** Every append input accepts an optional assertion that server code prepares
   with `prepareD1BatchAssertion` on the same binding. The batch runs it first, before the
   conditional append. When it aborts, the batch rolls back, no revision is created and the
   operation throws the database error: the Kit neither reads its text nor turns it into a
   refusal, and the App re-checks its own policy to answer. The assertion carries the Product's
   policy, such as an authorization that may change between the App's check and the commit; the
   Kit decides none. Caller placement is
   [Guard an append with a precondition](../../../../packages/instructions/README.md#guard-an-append-with-a-precondition).
7. **Planned form.** The planner follows the
   [`planAdmitNotifications`](../../../../packages/notifications/README.md#composing-admission-with-app-writes)
   pattern: same binding, statements contiguous and in order, results sliced to the plan. It
   returns the statements, the precondition first when given and the conditional append always
   last, the Kit-minted revision id, and the condition `changes() = 1`. An App write placed
   immediately after the statements and guarded by that condition commits exactly when the
   append inserted its revision: never on `head-conflict` or a stale head, and on refusal there is
   no statement. A failing App write aborts the batch and rolls the append back. The standalone
   operation executes the same plan as a batch of its own, so both forms share one mutation and
   the same refusals. The App owns that write and its policy; trials take no App write.

### D5 — Trials

One row per reserved trial is the Organization's charge for its UTC day, kept on every outcome. A
row starts unfinished and records its outcome once. No trial row holds instructions, input,
prompt, output, preview or error text, and no trial row is deleted.

**Ceilings.** 5 trials per UTC day for one Organization: all Automations, Apps and entry points on
that D1. One trial takes at most the definition's `attempts`. Each attempt sends `maxTokens` as
the smaller of `outputTokens` and the remaining total; `totalTokens` caps the sum of every
attempt's reported `tokens`. The daily limit is a Kit constant; changing it requires an amendment.
The UTC day is that of the reservation instant on the server clock, never a request value. A trial
reserved before 00:00 UTC counts for that day whenever it ends.

`runInstructionTrial` takes the scope, a revision id, the App's input, `buildPrompt` and
`validate`, the actor id, the definitions, an optional precondition, and the D1 binding, the
inference binding and the ADR-0029 server config. Result shapes are the
[Interface](../../../../packages/instructions/README.md#interface) section. It proceeds in this
order:

1. **Check.** The definition's `profile` must be a configured profile under the connector's own
   rule, or the operation throws `DEFINITION_INVALID`. The revision is read in the scope; an absent
   one returns `revision-not-found`.
2. **Prompt.** `buildPrompt({ instructions, input })` returns the prompt string. `instructions`
   is that revision's stored content and nothing else. A throw makes the operation throw
   `PROMPT_FAILED`.
3. **Reserve.** The Kit mints the trial id, then one batch increments the Organization's count for
   the UTC day only while it is below 5, and records the trial under that id as started with its
   scope, revision id, actor, day, Profile and ceiling. At the limit it returns
   `trial-quota-exhausted` and writes nothing. Of concurrent requests for the last slot, exactly
   one reserves. This is the trial's only reservation; it covers every attempt. The optional
   precondition is an assertion that server code prepares with `prepareD1BatchAssertion` on the
   same binding, as in D4. The batch runs it first, before the count and the record. When it
   aborts, the batch rolls back: no count changes, no trial exists and no call follows. The
   operation throws `TRIAL_UNCONFIRMED` without reading the database error. A reservation batch
   carries no App write.
4. **Attempt.** Each attempt is one `complete` call through the definition's Profile only, with a
   server config reduced to that Profile with `collectLog: false`, and with `maxTokens` the smaller
   of `outputTokens` and the remaining total. At most `attempts` calls; reported usage is checked
   after each. The route keeps its provider order, fallback, timeout, retries and budget. After a
   call, its `tokens` are added; a total above `totalTokens` ends the trial as `ceiling-exceeded`
   and discards the output. Otherwise `validate({ input, output })` returns `{ valid: true, preview }`
   or `{ valid: false }`. A throw from `validate` ends the trial as `validator-error`.
5. **Next.** A valid output ends the trial as a success. After an invalid output, or an
   `InferError` `TIMEOUT` or `GATEWAY_EXHAUSTED`, the next attempt starts only when one remains
   and reported usage is still below `totalTokens`; otherwise the trial fails with that attempt's
   failure. `BUDGET_REFUSED` ends the trial at once as `budget-refused`, and any other
   `InferError` as `inference-failed`. `MALFORMED_ANSWER` is among them: the gateway answered,
   and any usage it reported does not reach the Kit, so no later attempt may record success over
   it. Every attempt uses the same Profile; the Kit never switches Profile, raises a ceiling or
   reserves again.
6. **Finish.** One write records the outcome, conditional on the trial still being started. A
   success writes the evidence. Only a Kit-run attempt whose output `validate` accepts records
   success evidence.

Denials in steps 1 to 3 make no call and charge nothing. Once reserved, the charge stays on any
outcome; there is no refund operation. The Kit never propagates, logs, stores or wraps an error
thrown by `buildPrompt` or `validate`, since it may carry content; an App that needs its own
error captures it inside the function. A denial before reservation is `{ ok: false, reason }`. A
charged success is `{ ok: true, trialId, outcome: 'succeeded', preview }`. A charged failure is
`{ ok: true, trialId, outcome: 'failed', failure }`, where `failure` is `inference-failed` (an
`InferError` other than `BUDGET_REFUSED`), `budget-refused`, `output-invalid`, `validator-error`
or `ceiling-exceeded`.

**Interruption.** From the reservation batch on, a storage failure, an aborted precondition or
an error from the inference call other than an `InferError` makes the operation throw
`TRIAL_UNCONFIRMED` with the trial's id and nothing else, and no preview. The stored trial is then
the only outcome, and `readInstructionTrial(scope, trialId)` returns it: `trial-not-found` when
the reservation rolled back or its precondition aborted (nothing charged); `unfinished` when the
finish rolled back or never ran, including an interruption (charged, no evidence); `succeeded` or
`failed` when the finish committed, even with its acknowledgement lost (charged; evidence only on
`succeeded`). The Kit never re-checks an App condition after the reservation commits. An
`unfinished` trial is never evidence and nothing resumes or completes it. A trial is not a
durable execution and has no durable owner ([ADR-0018](./0018-durable-execution-ownership.md) D1).
No exported operation finishes a trial. An App reads the trial before trying again.

**Evidence.** Success evidence is a trial row whose outcome is `succeeded`. It binds exactly one
Organization, Automation and revision. Only step 6 writes it, after a Kit-run bounded inference
over that revision's content and the App's acceptance of that output. No operation accepts an
outcome, a success flag or evidence from its caller. `listInstructionTrials` returns trial rows
for a scope, optionally for one revision, in the ADR-0010 envelope.

**Preview.** The preview exists only in the successful result. The Kit never stores, logs or
returns it elsewhere. The App returns it only to the caller it authorized.

**No effect.** A trial never runs the Automation. It admits nothing, writes no pin, changes no
selection, invokes no tool, starts no Workflow or plan run, sends and publishes nothing, and writes
no App data. The Kit calls only `buildPrompt` and `validate`; keeping them free of effects is the
App's obligation.

### D6 — Tested activation and rollback

A selection names the scope's Active revision under a version that grows by one per activation
and never clears. Only a revision with success evidence in the scope
becomes active. Operation signatures are the
[Interface](../../../../packages/instructions/README.md#interface) section.

1. The selection version is 0 while no revision has ever been active. Each committed activation
   adds 1; the version never decreases or repeats. Nothing returns the scope to version 0.
2. One batch commits an activation only when the revision exists in the scope, success evidence
   for it exists in the scope, the expected version is current and the target is not already
   active. It records the target, the new version, the actor and the time. The planned activation,
   executed as a batch of its own, has the same refusals.
3. A switch away and back adds 2, so a request prepared before it fails with `selection-conflict`.
   Of concurrent activations with the same expected version, one commits.
4. Rollback is an activation of an earlier tested revision, such as the one active before. It has
   no shortcut and no separate operation.
5. Nothing clears the selection. After the first activation, the scope never returns to having no
   Active revision. Returning to the Product default is a default copy (D4), then a trial, then an
   activation.
6. **Precondition.** Every activation input accepts an optional assertion that server code
   prepares with `prepareD1BatchAssertion` on the same binding, as in D4. The batch runs it first.
   When it aborts, the batch rolls back, the selection does not change and the operation throws
   the database error, unread. A rollback is an activation and takes it the same way. The
   assertion carries the Product's policy, such as a grant revoked after the App's check.
7. **Planned form.** The planner follows D4 step 7: same binding, statements contiguous and in
   order, results sliced to the plan. It reads nothing and returns the statements (the
   precondition when given, a read of the state the activation sees, then the conditional
   activation, always last), the target revision id, the proposed selection version (the expected
   one plus 1) and the condition `changes() = 1`. An App write placed immediately after the
   statements and guarded by that condition commits exactly when the activation committed: never
   on a refusal or a stale version. A failing App write aborts the batch and rolls the activation
   back. The interpreter classifies a refusal from the read in the same batch, in D3 table order.
   The standalone operation executes the same plan as a batch of its own, so both forms share one
   mutation and the same refusals. The App owns that write and its policy; trials take no App
   write.

### D7 — Admission pin and replay

A pin freezes, per admission key, the Active revision at admission or, while none is active, the
current Product default version. A default row records one Product default version's content per
scope, once. Default rows and pins never change, and no row of this module is deleted. Operation
signatures are the [Interface](../../../../packages/instructions/README.md#interface) section. The
planner follows the
[`planAdmitNotifications`](../../../../packages/notifications/README.md#composing-admission-with-app-writes)
pattern: same binding, contiguous statements in order, results sliced to the plan. A pin is
`{ source: 'revision', revisionId }` or `{ source: 'default', defaultVersion }`.

1. **Key.** The admission key is the caller's stable identity for one durable admission, such as
   its admission row id, Workflow instance id, job id or plan run id: 1 to 128 printable ASCII
   characters (U+0020 to U+007E), unique in the scope and reused by every retry of that admission.
2. **Default row.** The batch records the definition's current Product default for the scope when
   that version is absent. Planning reads only that version's row: when the scope already holds it
   with other content, planning returns `default-version-conflict` and no statement, even for a
   key that already has a pin. A conflicting row recorded between planning and commit aborts the
   batch, which then throws. A recorded default version never changes.
3. **Pin.** When the key has no pin, the batch inserts one: the Active revision at commit if there
   is one, otherwise the current default version. When the key has a pin, the batch leaves it and
   returns it. The planned admission, executed as a batch of its own, does the same.
4. **Atomicity.** In the planned form, the pin commits only with an App admission that commits.
   The App places its admission write first, then a guard prepared with `prepareD1BatchAssertion`
   that aborts the batch when that write admitted nothing, such as `changes() <> 1`, then the
   planned statements. A refused App admission therefore rolls the pin back. An App whose
   admission is idempotent and writes nothing on a retry resolves the existing pin instead of
   planning again. In the standalone form the pin commits alone; if the caller then fails to
   create its execution, the pin stays and a retry with the same key receives it.
5. **Concurrency.** An admission concurrent with an activation pins the selection that committed
   first, never a mix. Appends and trials never change what an admission pins.
6. **Resolution.** `resolveInstructionPin` reads only the pin and the revision or default row it
   names, never the selection, the head, the definitions or the current default. A replay, retry or
   resume therefore resolves the same content after an edit, a switch, a rollback or a Product
   default change. A missing pin returns `pin-not-found`: the caller fails its step, and the Kit
   never substitutes the Active revision, the latest revision or the current default.
7. **No active revision.** Until the first activation, every new admission pins the Product
   default version current at that admission. Tested revisions in the history are not used until
   one is activated.

The caller's existing durable owner carries the admission key, and each step resolves it. The Kit
adds no execution, owner, runner, resume or retry. A governed plan run may use its run id as the
key: the pin is not part of the Runner View, mints no Capability Grant and changes no permit, and
`@kit/flows` is unchanged.

### D8 — Product and Kit responsibilities

| Concern                 | Product                                                                                                   | Kit                                                             |
| ----------------------- | --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Authorization           | Decides which Module, Role–module grant, session or key may list, edit, try or activate, before each call | Scopes every operation; authorizes nothing                      |
| Commit-time checks      | Prepares preconditions and the writes composed with an append, activation or admission (D4–D7)            | Runs them in their batch; interprets none                       |
| Definitions             | Declares keys, Profile, ceiling and default versions in server code                                       | Validates them; reads none from a request                       |
| Prompt construction     | `buildPrompt`, including business data and output schema                                                  | Passes only the scoped revision's content                       |
| Business validation     | `validate`, and the preview it returns                                                                    | Records success only when it accepts a Kit-run attempt's output |
| Confirmation            | The human confirmation and the selection version it displayed                                             | Compare-and-set on that version                                 |
| Publication and effects | Everything done with Automation output; never publishing a preview                                        | Stores and logs no output or preview                            |
| Data                    | Trial input and business records                                                                          | Stores neither                                                  |
| Surfaces                | UI, HTTP routes and MCP tools                                                                             | None; invariant 7 is unchanged                                  |
| State transitions       | Calls the operations                                                                                      | Append, reserve and finish trials, activate, admit and resolve  |

The Kit registers no Module, Role–module grant or Capability Grant. Instructions are prompt text,
never authority: they cannot widen a grant, a permit or a tool registry.

### D9 — Schema adoption

The schema is the opt-in set `instructions` in the catalog
([ADR-0008](./0008-kit-schema-identity-product-compose.md) D4), not part of `core` or the default
`core,audit` selection. The App composes the Drizzle declarations from `@kit/instructions/schema`.
Each implementing change adds its own additive module ids to the set: history
(`instruction_history`), then trials (`instruction_trials`), then selection with pins and default
rows (`instruction_selection`). No published module changes. The adoption order, and that a later
sync appends new ids of a recorded set, is
[Adopt the set](../../../../packages/instructions/README.md#adopt-the-set).

A Product that does not adopt the set syncs nothing, gains no dependency and sees no change.
Opting out deletes the set from `sets`; applied rows stay. An operation whose module is not
applied throws its storage error; it never refuses or succeeds.

### D10 — Synthetic adoption and verification scenario

Implementing changes prove the contract with synthetic data and a controlled `InferenceBinding`
that returns scripted chat completions and counts calls. No test calls a gateway or names a
provider. Each slice proves its own steps on fresh and upgraded migrated SQLite templates
(`@kit/db/testing`).

Fixture: Automations `example.summary` and `example.title`, each with default `v1`, Profile
`trial`, ceiling 2 attempts, 64 output tokens and 256 total tokens; Organizations `org-a` and
`org-b`; synthetic marker strings in every instruction, input and output. Steps 1 to 9 run in
order on one store; each of steps 10 to 18 starts from a copy of the store after step 9, on a new
UTC day.

| Step | Action                                                                                                                                               | Expected                                                                                                                                                       |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | Sync `instructions` on a fresh and an upgraded store                                                                                                 | Both apply; existing consumers' tests unchanged                                                                                                                |
| 2    | Admit `job-1` in `org-a`, then again                                                                                                                 | Default `v1` pinned, then the same pin, not created                                                                                                            |
| 3    | Append r1 against `null`; a second writer against `null`; r2 against r1                                                                              | r1; `head-conflict`; r2 with parent r1                                                                                                                         |
| 4    | Activate r1 at version 0                                                                                                                             | `revision-not-tested`                                                                                                                                          |
| 5    | Trial r1: first output invalid, second valid                                                                                                         | Succeeded on attempt 2 with preview; 2 calls; no marker in trial rows, errors or logs                                                                          |
| 6    | Activate r1 at version 0; admit `job-2`                                                                                                              | Version 1; `job-2` pins r1                                                                                                                                     |
| 7    | Ship default `v2`, resolve `job-1`; admit under definitions reusing `v1` for other content                                                           | `v1` content; `default-version-conflict`                                                                                                                       |
| 8    | Try and activate r2 at version 1; activate r1 at 2; retry a request made at 1                                                                        | Versions 2 and 3; `selection-conflict`                                                                                                                         |
| 9    | Append a default copy as r3, try it, activate it                                                                                                     | r3 has origin `v2`; selection moves to r3                                                                                                                      |
| 10   | Use the day's 5 trials across both Automations in `org-a`, then one more                                                                             | `trial-quota-exhausted`, call count unchanged; `org-b` unaffected; allowed after 00:00 UTC                                                                     |
| 11   | Race two requests for the last slot                                                                                                                  | Exactly one reserves                                                                                                                                           |
| 12   | Report usage above 256; return 429                                                                                                                   | `ceiling-exceeded` without evidence; `budget-refused` after one call                                                                                           |
| 13   | Read r1, resolve `job-1` from `org-b`                                                                                                                | `revision-not-found`; `pin-not-found`                                                                                                                          |
| 14   | Fail the App's statement in a planned admission batch                                                                                                | Neither pin nor App row                                                                                                                                        |
| 15   | On two fresh untested revisions, try both at once: roll back one finish, lose the other's acknowledgement after commit; then roll back a reservation | Three `TRIAL_UNCONFIRMED` with distinct ids; reads give `unfinished` (charged, not activatable), `succeeded` (activatable) and `trial-not-found` (not charged) |
| 16   | Planned admission whose guarded App write admits nothing                                                                                             | Batch aborts; neither pin nor App row; a later admission pins the then-current selection                                                                       |
| 17   | Race an admission against an activation                                                                                                              | The pin names the old or the new revision, matching commit order                                                                                               |
| 18   | `buildPrompt` throws; `validate` throws, each with a marker in its message                                                                           | `PROMPT_FAILED` with no charge; failed `validator-error`, charged; no marker in any result or error                                                            |

Behavioral tests do not prove a deployment.

## Compatibility

| ADR                                                       | Effect                                                                              |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| [ADR-0001](./0001-primary-axis-packages-compose-apps.md)  | This record licenses `@kit/instructions`; no Product domain enters it               |
| [ADR-0005](./0005-flows-platform-agentic-workflows.md)    | Grants, permits, registries, Runner View and plan runs unchanged                    |
| [ADR-0008](./0008-kit-schema-identity-product-compose.md) | New opt-in set and additive module ids; no applied file edited                      |
| [ADR-0010](./0010-list-page-cursor-envelope.md)           | History and trial listings use the page envelope                                    |
| [ADR-0012](./0012-kernel-persistence-request-context.md)  | Schema export per capability; operations live behind the schema they own            |
| [ADR-0018](./0018-durable-execution-ownership.md)         | No execution or owner added; pins compose on the caller's owner                     |
| [ADR-0026](./0026-request-authorization-kit-core.md)      | Product policy after admission decides who may call                                 |
| [ADR-0029](./0029-inference-connector-ai-gateway.md)      | Profile name only; codes unchanged; adds `configuredProfile`; trials collect no log |

## Implementation state

go-silex/unkillable-kit#751 created the Package with D2–D4, the planned append and its
precondition, and the `instruction_history` module, proven by D10 steps 1, 3, 9 (the copy) and 13
(the revision read) on fresh and upgraded stores; the
[Package README](../../../../packages/instructions/README.md) records the exported spelling.
go-silex/unkillable-kit#752 added D5, its reservation precondition and the `instruction_trials`
module, proven by D10 steps 1 (the trials module), 5, 8 and 9 (their trials), 10, 11, 12, 13, 15
and 18 on fresh and upgraded stores, plus a native D1 run of the guarded
reservation. go-silex/unkillable-kit#753 added D6 with its precondition and planned form, D7 and
the `instruction_selection` module, proven by D10 steps 1 to 9 in order with every module, 13 (the
pin resolution), 14, 15 (activation of the interrupted trials' revisions), 16 and 17 on fresh and
upgraded stores, plus native D1 runs of the guarded activation and rollback, the planned
activation with an App event and the guarded admission; the Package README records the full
adoption. Each change keeps the names, reasons and codes of this record.

## Known limits

- **Evidence does not expire.** A later change of Profile, ceiling, prompt construction,
  validation or default does not invalidate it. A Product that needs fresher evidence refuses
  activation under its own policy before calling the Kit.
- **Product trust.** The Kit cannot check that `buildPrompt` uses the instructions, that
  `validate` is meaningful or effect-free, or that the definitions match what production uses.
- **Clock of the day.** The reservation instant and its UTC day come from the Worker clock just
  before the reservation batch. A batch that commits just after 00:00 UTC counts for the day it
  was prepared in; no stored day ever holds more than 5 trials.
- **Unseen usage.** A failed call reports no usage, and a malformed answer ends the trial
  without its usage in `tokens`. Prompt tokens are known only after a call, so
  an oversized prompt ends a trial as `ceiling-exceeded` after one call. The App bounds its input;
  the route's budget bounds spend.
- **Log collection.** `collectLog: false` asks the gateway not to collect the request's log; it
  does not prove deletion (ADR-0029 D2).
- **Lost acknowledgement.** A reservation whose acknowledgement is lost may consume a slot without
  a call; `readInstructionTrial` tells whether it did. A retried append or activation then reports
  a conflict; the App reads the head or the selection to learn whether its write committed. A
  retried admission returns the existing pin.
- **Frozen copy.** An Organization that returns to the default through a copy keeps that content;
  later Product default versions reach only Organizations that have never activated a revision.
- **One D1 per quota.** The daily count is per database; Apps on separate databases count apart.
- **Selection history.** The Kit keeps the current selection with its actor and time, not a log
  of earlier activations. An App that needs one records its own audit.
- **No retention.** Revisions, trials, selections, pins and default rows accumulate. Storage
  refuses deleting a trial, a selection, a pin or a default row, and keeps any revision that one
  of them names, so nothing is erased; a later amendment decides retention. An admission that
  never creates its execution leaves an unused pin.
- **Default conflicts block admission.** While the definitions reuse a recorded default version
  for other content, every admission in that scope is refused, including the retry of a key that
  already has a pin; resolution is unaffected. Shipping a new version ends it.

## Alternatives rejected

| Alternative                                       | Why rejected                                                                                  |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Mutable instructions edited in place              | A retry reads other content; no rollback target; evidence cannot bind to content              |
| Clearing the selection to restore the default     | An untested path back; the default it returns to may have changed since                       |
| The App records trial success                     | Success independent of a real trial of the revision                                           |
| Quota per entry point or per Automation           | Entry points and Automations multiply spend; the operator chose one count per Organization    |
| Refund of failed trials                           | Provider failures would make the quota unbounded and reward retry loops                       |
| Fall back to the latest revision on a missing pin | Silent substitution in admitted work                                                          |
| Trials as governed plan runs                      | A test would mint grants and start a durable execution; a trial must never run the Automation |
| Previews or outputs kept as evidence              | Content in records the Kit retains                                                            |
| A durable trial resumed after interruption        | A second owner or hand-built resume for one bounded call; interruption is a charged failure   |

## Related

- [ADR-0001](./0001-primary-axis-packages-compose-apps.md) ·
  [ADR-0005](./0005-flows-platform-agentic-workflows.md) ·
  [ADR-0008](./0008-kit-schema-identity-product-compose.md) ·
  [ADR-0018](./0018-durable-execution-ownership.md) ·
  [ADR-0029](./0029-inference-connector-ai-gateway.md)
- go-silex/unkillable-kit#750 (this decision) · go-silex/unkillable-kit#751 ·
  go-silex/unkillable-kit#752 · go-silex/unkillable-kit#753
- `packages/db` · `packages/infer` · [Kit schema sync](../../kit-schema-sync.md)
