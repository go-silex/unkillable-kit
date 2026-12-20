# @kit/instructions

Automation instructions per Organization: validated definitions, immutable compare-and-set revisions, bounded trials whose stored `succeeded` outcome is the only success evidence, compare-and-set selection of tested revisions, and admission pins that freeze what each admitted execution runs. It authorizes nothing, runs no Automation and holds no Product domain ([ADR-0032](../../docs/kit/architecture/adr/0032-tested-automation-instructions.md)).

Exports: `@kit/instructions` (definitions and error codes; no SQL), `@kit/instructions/schema`, `@kit/instructions/repos` over the App's raw `KitD1Database`.

## Adopt

The schema is the opt-in `instructions` set. A Product that does not adopt it syncs nothing and gains no dependency. Sync and apply through the [product consumer contract](../../docs/kit/product-consumer-contract.md) before deploying callers. An operation whose module is not applied throws its storage error, never a refusal. Without `instruction_trials`, `runInstructionTrial` throws `TRIAL_UNCONFIRMED` with nothing charged or called. A revision tried successfully before an upgrade stays activatable after it.

Call from server code after the Product's own authorization. Take `organizationId` from the authorized server context and `actorId` from the authenticated principal, never from a request body.

## Shared rules

Every operation is one scope. A revision of another Organization or Automation reads as `revision-not-found`. A storage failure throws and is never a refusal or an absence. A malformed scope, id, actor or cursor, or a result slice whose length or rows do not fit the plan, throws `INPUT_INVALID`. An unknown automation key throws `AUTOMATION_UNKNOWN` before any database access.

Content is non-empty valid UTF-8 of at most `INSTRUCTION_CONTENT_MAX_BYTES` (16,384), stored as given; otherwise `content-invalid`. No result, refusal or error carries content except `readInstructionRevision`, `resolveInstructionPin`, and the bound statements of an append or admission plan. Execute a plan; never log or serialize it.

A `precondition` is a statement from [`prepareD1BatchAssertion`](../db/src/guarded-batch.ts) on the same binding. The Kit places it first and does not interpret its error. When it aborts, D1 rolls the batch back. Append and activation throw the D1 error unchanged. A trial reservation throws `TRIAL_UNCONFIRMED`, and that trial then reads `trial-not-found`. The Kit never decides Product policy and does not re-check a grant after a reservation commits, so a grant revoked during the call keeps the charge and the outcome.

## Append

`appendInstructionRevision` commits only against the current head (`null` when the history is empty). Of two writers on one head, one commits and the other gets `head-conflict` with nothing written. A revision never changes. An append never activates, and a new revision is untested even when its content equals a tested one. `{ origin: 'default-copy' }` records the definition's current default as an ordinary revision. After a lost acknowledgement, a retry reports `head-conflict`: list the history to see whether the first commit landed.

`planAppendInstructionRevision` validates and returns bound statements, a minted `revisionId` and `appendedWhen` (`changes() = 1`), or `content-invalid` and no statement. Statements are the precondition when given, then one conditional insert, always last. To record the append in the same transaction, follow [composing admission with App writes](../notifications/README.md#composing-admission-with-app-writes): same binding; keep `plan.statements` contiguous and in order; place the App write immediately after them, guarded by `appendedWhen`; pass `interpretAppendInstructionRevisionResults` exactly that slice. A shifted slice can misreport the outcome. On `head-conflict` neither write lands. A failing App write aborts the batch and rolls the revision back.

## Try

`runInstructionTrial` runs the revision's stored content through the App's `buildPrompt` on the definition's Profile and records the outcome. Each Organization has `INSTRUCTION_TRIALS_PER_DAY` (5) trials per UTC day on one D1, shared by every Automation. In order:

1. The Profile must pass `configuredProfile`, else `DEFINITION_INVALID`. The revision must exist in scope, else `revision-not-found`. `buildPrompt` must return a string, else `PROMPT_FAILED`. None of these charges or calls.
2. One batch reserves a slot, else `trial-quota-exhausted` with nothing written. Concurrent requests for the last slot reserve exactly one. The charge stays on every later outcome.
3. Each attempt calls `complete` with only that Profile, `collectLog: false`, and `maxTokens` the smaller of `outputTokens` and the remaining `totalTokens`. Reported usage above `totalTokens` ends as `ceiling-exceeded` and discards the output. An invalid output, a timeout or an exhausted gateway retries while an attempt and tokens remain. HTTP 429 ends as `budget-refused`. A malformed answer, whose usage never reaches the Kit, ends as `inference-failed`.
4. One write records the outcome. Only a valid output after a bounded call writes `succeeded`, the sole evidence for that Organization, Automation and revision.

The Kit stores, logs and returns no instructions, input, prompt, output, preview, gateway id or error text, except the preview on success. Return that preview only to the caller you authorized. A throw from `buildPrompt` or `validate` is not propagated. A trial writes no App data, runs no Automation and activates nothing; both functions must be free of effects.

From the reservation on, a storage failure, an aborted precondition or an unexpected inference error throws `TRIAL_UNCONFIRMED` with `trialId` and nothing else. Read that trial before trying again: `trial-not-found` means the reservation rolled back (nothing charged); `unfinished` is charged and is never evidence; `succeeded` or `failed` means the finish committed, and only `succeeded` is evidence.

## Activate

`activateInstructionRevision` makes a revision active when `expectedVersion` is the current selection version (`0` before any activation). Read it with `readInstructionSelection`, show it to the human who confirms, and pass back the version that human saw. It refuses, in order: `revision-not-found`, `revision-not-tested` (no `succeeded` trial of that exact revision and scope), `selection-conflict`, `already-active`. A request prepared at version 1 stays refused after the selection moves away and back. A rollback is an activation of an earlier tested revision. Nothing clears the selection: to return to the Product default, append `{ origin: 'default-copy' }`, try it, then activate it. A lost acknowledgement retried at the old version reports `selection-conflict`.

`planActivateInstructionRevision` reads nothing up front. Statements are the precondition when given, a read of the state the activation sees, then the conditional activation, always last. Compose App writes as for an append, guarded by `activatedWhen`. The interpreter reports a refusal from the read in the same batch. A trial takes no App write.

## Admit and resolve

At each durable admission (a job, a Workflow instance, a plan run), pin what will run under a stable admission key, then resolve that key on every step, including replay and resume. The pin is the Active revision at commit or, while no revision has ever been active, the Product default version current at that admission. The batch records that default version for the scope when it is absent. A recorded default version never changes.

`default-version-conflict` means the scope already holds the current default version with other content. Ship a new default version. Planning returns this with no statement, even when the key already has a pin. A retry of the same key returns the existing pin with `created: false`. An admission concurrent with an activation pins whichever selection committed first.

`resolveInstructionPin` reads only the pin and the revision or default row it names. The same key resolves the same content after an edit, a switch, a rollback or a new default. `pin-not-found` means no pin under that key in this scope: fail the step. The Kit never substitutes the Active revision, the latest revision or the current default. The pin mints no grant and changes no permit.

`planAdmitInstructionPin` returns the default row, the conditional pin, then the read of the key's pin. Place the App admission write first, then a guard that aborts the batch when that write admitted nothing, then the plan's statements. The pin then commits only with an admission that commits. An App whose retry writes nothing resolves the existing pin instead of planning again. `admitInstructionPin` commits the pin alone; if the caller then fails to create its execution, the pin stays and a retry with the same key receives it.

## Limits

Evidence does not expire when Profile, validation or the default later changes. The Kit keeps the current selection, not an activation log. Rows accumulate. Storage refuses deleting trials, selections, default rows and pins, and keeps any revision one of them names. While the definitions reuse a recorded default version for other content, every admission in that scope is refused; resolution is unaffected.
