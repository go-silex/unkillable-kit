# Testing

Rules the scripts cannot state: which lane runs, what merge protection does not enforce, and how auth, debt and dependency updates are admitted. Task lists are the `validate:full` and `validate:tooling` scripts in root `package.json`. Numeric floors are each workspace's `makeCoverage(...)` call.

## Gates

Local is the gate. CI repeats the applicable checks. It is not where a red is discovered.

| Command                        | Runs                                                                                                                                                                                                  |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun run validate:full`        | Root quality gate: the tasks named in that script, including lock provenance, lint, typecheck, banlist, `debt:check`, `test:coverage`, `license:check`, `quality-gates:check`, build, smoke and knip. |
| `bun run validate:tooling`     | Tooling self-tests named in that script. Not a substitute for `validate:full`.                                                                                                                        |
| `bun run test:coverage`        | Native Vitest coverage per workspace (`scripts/kit/test-coverage.ts`). Does not run the Root gate.                                                                                                    |
| `bun run test:ci-join-no-node` | Replays the final `ci` join with Node off `PATH`.                                                                                                                                                     |
| `bun run debt:check`           | Suppression scan. Self-test: `bun run test:debt`.                                                                                                                                                     |
| `bun run license:check`        | SPDX allowlist, then `--self-test`. `UNKNOWN` warns. Not a malware scan.                                                                                                                              |
| `bun run quality-gates:check`  | File length, then folder size. Ignores inherited exemption overrides.                                                                                                                                 |
| `bun run env:check`            | Example-api schema against example files. DX only; not production secrets.                                                                                                                            |
| `bun run deps-guard -- …`      | Supply-chain guard. `bun run test:deps-guard` is on the tooling lane, not in `validate:full`.                                                                                                         |

Pre-push (`.lefthook/pre-push/`, `scripts/kit/pre-push-validate.ts`) runs the upstream guard and the secret scan, then `scripts/kit/select-tooling.ts`, before a lane writes the checkout. The lane is skipped only when stdout is exactly `tooling lane: skip` and the status is 3. Any other result runs tooling. The hook then runs `validate:full` and, unless skipped, `validate:tooling`. With at least eight logical CPUs and a usable `taskset` set, the lanes run together (four CPUs for tooling, the rest for `validate:full`). Otherwise they run in series. Each lane finishes; one failure refuses the push. A push that only deletes remote refs runs no lane. The lanes check this checkout only.

On a complete checkout, `validate:full` runs independent checkout readers two at a time, then the rest in recipe order. A partial clone runs the recipe serially. Local `validate:tooling` takes four tasks at a time, in recipe order, and starts none after a failure. A CI tooling shard takes two.

Product pre-push may narrow coverage to touched enrolled Product Apps and their dependents. Uncertainty runs the full bar. Hosted CI remains authoritative.

The final `ci` job joins receipts for the current attempt only. Re-running failed jobs is unsupported: evidence from the earlier attempt is never reused. Use "Re-run all jobs" on the same SHA. `bun run test:ci-join-no-node` covers Kit and Product receipts with tooling selected and skipped.

`bun run test:e2e:ci` and `bun run test:e2e:design-system` are not in `validate:full` or Lefthook. `packages/config/` is a tooling-asset directory (no manifest, no `@kit/config`). Shared coverage options are `packages/config/vitest-coverage.mts`.

## Coverage

`makeCoverage(directoryName, thresholds)` in `packages/config/vitest-coverage.mts` sets the shared v8 include and exclude. Each workspace passes its floors. A partitioned App keeps exactly the four global floors: CI parts defer them and the merge applies them to the full map. A glob or object `perFile` floor fails the parts closed. The merge reads `coverage/<App directory>/coverage-summary.json`, so the name passed to `makeCoverage` must be that directory, as the Kit Apps do.

Membership comes from each workspace `test:coverage` script. Kit tiers live in `scripts/kit/test-coverage.ts`. Product tiers live in `config/product/coverage-order.txt` (`<high|medium|lower> <workspace>`). An undeclared, stale or duplicate workspace fails. `COVERAGE_ONLY` and `COVERAGE_CHANGED_BASE` are mutually exclusive and do not run the Root gate. Partition lines (`config/product/coverage-partitions.txt`: `apps/<name> <N>`, N in 2–8; Kit `COVERAGE_PARTITIONS`) fail closed when invalid and do not change local runs. Local coverage is one process per workspace. HTML is skipped when `GITHUB_ACTIONS=true`.

Support directories, DOM setup, the private auth SQLite fixture and the Node-only Worker alias are excluded. Do not raise ui or web percent by rendering every export. Never lower an auth floor or delete a negative case to go green.

Optional weights live in `config/kit/coverage-file-weights.json` and `config/product/coverage-file-weights.json`. Refresh from every `coverage-raw-*` artifact of a complete green run before its retention expires. A part manifest alone does not prove the run was green.

```sh
bun scripts/kit/root-gate-coverage-weights-cli.ts refresh apps/my-api /path/to/part-1 /path/to/part-2
bun scripts/kit/root-gate-coverage-weights-cli.ts print apps/my-api
```

Missing or invalid weights use native sharding. A wrong-owner or undeclared App is refused. Remove an App's weights in the same change that retires its partition.

## Ownership

| Layer              | Owns                                              | Does not own                   |
| ------------------ | ------------------------------------------------- | ------------------------------ |
| `packages/*`       | Public API of the capability                      | Product scenarios              |
| `apps/example-*`   | HTTP composition, dual auth, IDOR, CORS, cookies  | Re-implementing package crypto |
| `apps/<product>-*` | That product's domain risks                       | Forks of `@kit/*`              |
| `scripts/kit/*`    | Architecture gates (names in root `package.json`) | Domain behaviour               |

Put the test next to the contract it locks. A package unit test does not replace an Example App composition test, or the reverse.

## Risk tiers

The numbers are the `makeCoverage` arguments, not this table.

| Tier | Scope                                                      | Rule                                                                            |
| ---- | ---------------------------------------------------------- | ------------------------------------------------------------------------------- |
| T0   | `@kit/auth`, `@kit/example-api`, front-end auth client     | Never lower auth floors without an ADR. Keep 401, IDOR and bad-signature cases. |
| T1   | `core`, `storage`, `db`, `types`, `@kit/api-client`, `mcp` | Raise when the surface grows.                                                   |
| T2   | `@kit/ui`, `example-web` chrome                            | A low global percent is acceptable only while named contract suites stay green. |
| T3   | thin `email`, mcp-example smoke                            | Do not treat the percent as product security.                                   |

Starter API and starter web floors are in their Vitest configs. Starter HTTP tests cover authentication and Organization isolation; web smoke covers sign-in and the authenticated shell. Percent is a ratchet, not permission to delete cases.

## Pull requests

Use [`.github/PULL_REQUEST_TEMPLATE.md`](../../.github/PULL_REQUEST_TEMPLATE.md). The test plan lists commands actually run (`bun run validate:full`, or `bun run --filter @kit/example-api test`).

| Touched                 | Required                                                                               |
| ----------------------- | -------------------------------------------------------------------------------------- |
| Auth, keys, cookies     | Update the seams below. Proof, and review by someone who did not implement the change. |
| New protected resource  | Unauthenticated rejection and an IDOR case for that resource.                          |
| `packages/*` public API | A package unit test, and an Example App that still composes it.                        |
| UI primitive            | A contract test in `packages/ui`, or a stated reason.                                  |
| Front-end API client    | `credentials: 'include'` stays green.                                                  |
| Product domain          | Must not land in `packages/*`.                                                         |

A useful test names the failure and asserts the public contract (status, `error.code`, cookie flags). Do not use elapsed time, sampled memory or queue depth as a proxy for correctness. Refuse a happy path with no negative, `expect(true)`, and deleting negatives to satisfy a floor.

## Auth test seams

Lock the stable wire, not Better Auth internals ([ADR-0002](architecture/adr/0002-session-hmac-interim-vs-better-auth.md)):

1. Crypto, session and `sk_` hash — `packages/auth` unit tests.
2. Cookie plus `sk_`, cookie flags, IDOR — `apps/example-api` integration.
3. `credentials: 'include'`, envelope map, 401 — `apps/example-web` `lib/api*`. UI chrome is not this seam.

Keep `auth-session-regression.test.ts` and `auth-org-regression.test.ts` green on the real Example App HTTP seam: missing, invalid, expired and deleted sessions; refresh and next-request revocation; alternating identities; nonmember privacy; suspended members; live membership changes; an unbound legacy key; audited super-admin break-glass. Example App coverage does not prove an external Product adopted the Kit.

## Trust and setup

Repository administrators, App managers, configured human operators, and trusted default-branch writers and dispatchers are in the trust boundary. Restrict who can change workflow definitions, Actions variables, the App installation and its key. GitHub administrators and writers can bypass process; this is not a defense against malicious trusted principals.

1. Create the target-only GitHub App, or use the installation covered by an explicit shared-App exception. Disable its webhook unless separately required. Store its PEM as the repository Actions secret `CI_APP_PRIVATE_KEY`; never commit or print it.
2. Set repository Actions variable `CI_APP_ID` to the App's Client ID for token minting. Record the same App's **numeric App ID**, distinct from the Client ID, and its **numeric bot user ID** from GitHub. Obtain the target repository's immutable numeric ID and the numeric GitHub user IDs of trusted human operators from GitHub, not from display names.
3. Set the following repository Actions variables. The operator list is a JSON array of numeric IDs, not logins or strings. On Free private repositories use repository-level values rather than relying on organization-level Actions values.

   | Variable                  | Value                                        |
   | ------------------------- | -------------------------------------------- |
   | `HEAD_AUTH_REPOSITORY_ID` | Target repository's numeric ID               |
   | `HEAD_AUTH_OPERATOR_IDS`  | JSON array of trusted human numeric user IDs |
   | `HEAD_AUTH_APP_ID`        | Numeric ID of the installed CI App           |
   | `HEAD_AUTH_BOT_USER_ID`   | Numeric user ID of that App's bot            |
   | `CI_APP_ID`               | App Client ID used to mint tokens            |

4. Grant the App **Contents**, **Workflows** and **Pull requests** read/write. GitHub supplies Metadata read. Merge tokens request only Contents and Workflows write; PR comment and label tokens request Pull requests write. A separate read-only `GITHUB_TOKEN` reads gate evidence.
5. Check that the default branch has these workflows and that the variables and secret are available. An App ID without its key is an error. Test minting only in an authorized exercise: dispatch can land other eligible PRs. If the App is off, follow the [manual landing procedure](#manual-landing-with-an-app-only-ruleset) wherever an App-only ruleset blocks ordinary manual landing.

All `HEAD_AUTH_*` variables must be valid together. Plugin discovery treats all absent as unconfigured **only after complete successful pagination**; that does not automatically select native protected-auto mode. Partial, malformed, unreadable or 403 responses fail closed. Preserve the existing native protected-auto mode when it is explicitly selected by its own process.

Without the App ID, a complete `HEAD_AUTH_*` policy permits read-only evaluation; all values absent skips evaluation. With any setting present, malformed or partial policy fails. Dependabot capture requires the App to record a withdrawal.

Payload filters skip irrelevant events; trusted preflight rereads protocol comments. See the [wakeup contract](#merge-wakeup-contract) for recovery.

## Optional main ruleset

This is an operator-only rollout, not an assertion that a ruleset is installed. Public repositories can use branch rulesets; check availability and effective inherited rules for each repository. Keep the maintained gate and Dependabot lane enabled. Confirm the configured App installation and current exact-head policy work before changing settings; otherwise the ruleset can stop all landing. Coordinate a quiet window, drain in-flight gate jobs and check open PRs before applying: a ruleset changes live merge behavior. Do not run the following commands as part of an ordinary PR.

The `update` restriction is essential: PR and green-check requirements alone still allow a writer to merge a green but unadmitted PR. Only the configured App can bypass the ruleset and only through a pull request; on that path it bypasses the PR and check rules as well. Protect its key and workflow provenance. The gate must continue to enforce admission, non-draft, checks and Dependabot base/head evidence. Administrators and App managers can change this policy or credentials; this is not protection against them. GitHub-native approval cannot substitute for the receipt protocol: an author cannot approve their own PR, and native rules do not encode the protocol's issuer, withdrawal, exact selected receipt or Dependabot evaluated-base binding.

**Before activating on `main`**, use an explicitly authorized disposable test repository or branch with the same App installation, equivalent rules and `pull_request` Integration bypass to demonstrate that the actual App token can merge an admitted PR through `pulls.merge`. Also test a Dependabot lane where applicable. GitHub's behavior for this Integration actor has not been established by this runbook; if either required positive test fails or cannot be performed, stop and do not activate. A test branch needs the equivalent target ref and a separate test ruleset, not the production `main` ruleset below. Other inherited rules can affect results; repeat the authorized positive and negative exercises after activation.

The check producer ID below is GitHub Actions; verify both names and producer against current check runs before applying. This JSON targets only `main` and does not add required human approval, so the Dependabot lane remains owned by the gate:

```json
{
  "name": "main-ci-app-landing",
  "target": "branch",
  "enforcement": "active",
  "bypass_actors": [
    { "actor_id": 123456, "actor_type": "Integration", "bypass_mode": "pull_request" }
  ],
  "conditions": { "ref_name": { "include": ["refs/heads/main"], "exclude": [] } },
  "rules": [
    { "type": "update", "parameters": { "update_allows_fetch_and_merge": false } },
    { "type": "deletion" },
    { "type": "non_fast_forward" },
    {
      "type": "pull_request",
      "parameters": {
        "dismiss_stale_reviews_on_push": false,
        "require_code_owner_review": false,
        "require_last_push_approval": false,
        "required_approving_review_count": 0,
        "required_review_thread_resolution": false
      }
    },
    {
      "type": "required_status_checks",
      "parameters": {
        "strict_required_status_checks_policy": false,
        "required_status_checks": [
          { "context": "ci", "integration_id": 15368 },
          { "context": "TruffleHog", "integration_id": 15368 }
        ]
      }
    }
  ]
}
```

Save that JSON as `ruleset.json` in a private operator working directory. In the first block, replace `OWNER/REPO` with the intended target; all blocks require Bash and an authenticated administrator, not the App token. The guard rejects literal placeholders before any API call. `APP_ID` comes from the target repository's `HEAD_AUTH_APP_ID`, not the Client ID, bot ID or installation ID. Confirm independently that it is the App that actually merges.

```bash
REPO='OWNER/REPO' # replace with the intended target
[[ "$REPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ && "$REPO" != 'OWNER/REPO' ]] || { echo 'Set the target repository' >&2; return 1 2>/dev/null || exit 1; }
APP_ID="$(gh variable get HEAD_AUTH_APP_ID --repo "$REPO")" || { echo 'Cannot read App ID' >&2; return 1 2>/dev/null || exit 1; }
[[ "$APP_ID" =~ ^[1-9][0-9]*$ && "$APP_ID" != 123456 ]] || { echo 'Invalid or placeholder App ID' >&2; return 1 2>/dev/null || exit 1; }
jq --argjson id "$APP_ID" '.bypass_actors[0].actor_id = $id' ruleset.json > ruleset-ready.json || { echo 'Cannot prepare ruleset' >&2; return 1 2>/dev/null || exit 1; }
gh api "repos/$REPO/rulesets" --paginate
gh api "repos/$REPO/rules/branches/main" --paginate
cat ruleset-ready.json
```

**Stop and inspect:** confirm target, actor, ref, rules, check producer and existing inherited rules; confirm the positive Integration-actor test and rollout approval. The following is a separate execution step, not a continuation to paste blindly:

```bash
[[ "${REPO:-}" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ && "$REPO" != 'OWNER/REPO' ]] || { echo 'Set the target repository' >&2; return 1 2>/dev/null || exit 1; }
[[ "${APP_ID:-}" =~ ^[1-9][0-9]*$ && "$APP_ID" != 123456 ]] || { echo 'Invalid or placeholder App ID' >&2; return 1 2>/dev/null || exit 1; }
jq -e --argjson id "$APP_ID" '.bypass_actors | length == 1 and .[0].actor_id == $id and .[0].actor_type == "Integration" and .[0].bypass_mode == "pull_request"' ruleset-ready.json >/dev/null || { echo 'Ruleset actor mismatch' >&2; return 1 2>/dev/null || exit 1; }
RULESET_ID="$(gh api --method POST "repos/$REPO/rulesets" --input ruleset-ready.json --jq .id)" || { echo 'Creation failed; inspect before retrying' >&2; return 1 2>/dev/null || exit 1; }
[[ "$RULESET_ID" =~ ^[1-9][0-9]*$ ]] || { echo 'Invalid returned ruleset ID; inspect before retrying' >&2; return 1 2>/dev/null || exit 1; }
printf 'Record ruleset ID: %s\n' "$RULESET_ID"
gh api "repos/$REPO/rulesets/$RULESET_ID"
gh api "repos/$REPO/rules/branches/main" --paginate
```

Verify the full returned definition and effective rules. In an explicitly authorized controlled exercise with a non-bypass writer credential, attempt a fast-forward direct push of a disposable commit to `main` and attempt to merge a disposable, green, non-draft PR with no receipt. Both must be refused by GitHub, including the green PR: a failed check alone does not prove the update restriction. These are real write attempts: if either unexpectedly succeeds, stop, contain and restore through a reviewed PR; do not assume rejection. Separately exercise an authorized gate merge and a Dependabot lane, verifying exact head, checks and receipt; a successful ruleset read is not behavioral proof. Do not use the App credential for the refusal tests.

### Manual landing with an App-only ruleset

The update restriction blocks **all** human landings, including verified inactive-App fallback and the manual cutover landings, even for administrators without bypass. Before those operations, obtain operator approval for a bounded disable window, pause new admissions, drain gate jobs, and record the exact ruleset and other effective protections. Disable only this ruleset using the rollback block below; verify it is disabled. During the window ordinary writers may push or merge without the gate: restrict and monitor writers and perform only the separately authorized, independently reviewed, unchanged green heads required by the procedure. This is a mitigation, not equivalent enforcement; if the risk is unacceptable, do not proceed.

After the manual landings and any required cutover reset, restore this exact ruleset with the self-contained block below, verify its effective rules and re-run the authorized refusal exercises. Coordinate gate re-enable and fresh scan with the cutover procedure; then authorize and exercise a controlled Integration-actor gate merge before resuming ordinary admissions. If restoration or verification fails, keep ordinary admissions paused and escalate; do not claim protection.

For an approved rollback or temporary disable, replace both placeholders with the target and recorded numeric ID. This block is self-contained:

```bash
REPO='OWNER/REPO'
RULESET_ID='RULESET_ID'
[[ "$REPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ && "$REPO" != 'OWNER/REPO' ]] || { echo 'Set the target repository' >&2; return 1 2>/dev/null || exit 1; }
[[ "$RULESET_ID" =~ ^[1-9][0-9]*$ ]] || { echo 'Set the recorded ruleset ID' >&2; return 1 2>/dev/null || exit 1; }
gh api --method PUT "repos/$REPO/rulesets/$RULESET_ID" -f enforcement=disabled
gh api "repos/$REPO/rulesets/$RULESET_ID" --jq .enforcement
gh api "repos/$REPO/rules/branches/main" --paginate
```

To restore after the bounded window, use the same target and recorded ID, and independently confirm the ruleset definition before enabling:

```bash
REPO='OWNER/REPO'
RULESET_ID='RULESET_ID'
[[ "$REPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ && "$REPO" != 'OWNER/REPO' ]] || { echo 'Set the target repository' >&2; return 1 2>/dev/null || exit 1; }
[[ "$RULESET_ID" =~ ^[1-9][0-9]*$ ]] || { echo 'Set the recorded ruleset ID' >&2; return 1 2>/dev/null || exit 1; }
gh api "repos/$REPO/rulesets/$RULESET_ID"
gh api --method PUT "repos/$REPO/rulesets/$RULESET_ID" -f enforcement=active
gh api "repos/$REPO/rulesets/$RULESET_ID" --jq .enforcement
gh api "repos/$REPO/rules/branches/main" --paginate
```

Do not remove unrelated rulesets. A permanent rollback leaves the writer-bypass residual until another protection is verified.

## Shared-App owner exception

An owner may explicitly accept one shared merge App within an operating organization. This is an exception to the target-only recommendation, not equivalent isolation: compromise of a PEM available in a public repository can affect every repository reachable by that App, including private repositories. A small trusted human maintainer set does not remove that exposure.

- Approve the installation and credential-reader scope before enabling automation. Keep the operational inventory and audit details outside public issues; publish only the decision and its non-sensitive limits.
- Configure each repository's own immutable ID and authorized human issuers. Keep App/bot identity consistent with the installed App and scope minted tokens to the target repository and required operation. These token restrictions do not contain a stolen PEM.
- Preserve exact-head receipts, withdrawal, required checks and trusted executable provenance. External issue or PR authorship never grants merge authority or permission to execute contributed code with credentials.
- Supply repository-level credentials and policy for private repositories on GitHub Free. Review organization-secret distribution before a public repository can inherit it; one organization's accepted exception grants no authority in another.
- A confirmed key leak requires revocation and coordinated recovery for the affected installation. Neither a successful mint nor an approved exception proves least authority or completes the publication audit.

An existing accepted installation needs no new App merely to use the same merge implementation. Enable it only after repository policy, intended readers and actual mint/merge behavior have been verified under separately authorized conditions.

## Reviewed-head authorization

Authenticated PR comments—not labels—authorize the immutable repository and PR IDs,
PR number, exact head SHA and base branch. Native admission retains its review, integrity
and budget rules. Manual issuance requires a configured operator, reviewed SHA and evidence,
and honors native ownership. Only Dependabot requires the evaluated base SHA to remain current.

Publication rechecks the captured scope and physical predecessor, then reads back the receipt.
Confirm an explicit withdrawal before stopping, reviewing or making a protected push. After
withdrawal or conflict, require fresh admission; never silently rebase. Reconcile ambiguous writes
only by exact operation ID and payload.

A changed head cannot use its predecessor's receipt. For the reviewed lane, the gate also
compares the receipt timestamp with the latest reopen, force-push, head deletion or head restore
in the PR's GitHub timeline. This covers a reopened PR at the same SHA and a branch returning to a
previously reviewed SHA. A receipt must be strictly newer than the event. Unreadable history holds
the PR. This rule is checked during evaluation and again before landing; it does not depend on
an event-triggered write.

Explicit withdrawal is still needed to stop an unchanged PR without a lifecycle event. Prior
withdrawals keep their effect. The next evaluation can remove a stale `reviewed` hint if no
current receipt supports it. The write uses a separate `pull-requests: write` token and
rechecks the PR and receipt first. The hint is not removed at push time and never authorizes
a merge.

Readers paginate all authenticated records, across heads and lanes. Match numeric operator
IDs or both App and bot IDs; the machine grant lane also requires the Dependabot PR author.
GraphQL proves identity, repository and PR association, and no edit for the selected record
and each skipped event withdrawal. Invalid scope, malformed or edited records, duplicate
operations, missing predecessors and incomplete reads hold. Ordinary comments and untrusted
copies are not receipts.

After fresh checks, landing rechecks the exact receipt. A replacement needs new evaluation.
Workflow completions, protocol comments, integration-branch pushes, statuses and default-ref
dispatch can wake the gate. Jobs use default-branch code and policy and fetch PR facts from GitHub,
without producer artefacts or PR code.

Initial evaluation checks admission before quality: an unadmitted PR is reported with its authorization reason, not a green quality verdict. Admitted PRs receive the complete quality assessment. At landing, fresh quality precedes the final fresh authorization read and exact-receipt comparison.

The [wakeup contract](#merge-wakeup-contract) describes which completions
trigger evaluation and how to recover from missed delivery. Evaluations without candidates
mint no merge token; default-ref dispatch retains the configured-App mint diagnostic even with
none. Neither wakeup nor mint proves admission.

## Holds, repair and residual risk

- Inspect the current PR, head, scope, issuer configuration, comment stream and API errors. Repair missing permissions or invalid variables; a failed withdrawal is not a confirmed disarm. After a confirmed withdrawal, perform fresh source admission and explicit reissue for the current head. Do not delete a denial to restore authority.
- Assess [API capacity](#merge-wakeup-contract) per repository before admission or rollout. A rate-limit error or budget overrun calls for holding new admissions and an operator-approved containment or rollback decision. Disabling automation or limiting wakeups is separately authorized mitigation with manual recovery, not a correction; a rollback must retain admission, revocation and required-check success.
- Append-only is a publisher contract, not immutable GitHub storage: trusted deletion or editing away of history can remove evidence of a withdrawal. The reviewed lane also relies on the lifecycle history returned by GitHub.
- The [merge residual](#merge-residual-github-free-private) covers writes outside the gate after its final base read, older definitions and GitHub Free private limits.

## Workflow consumers and operations

- `merge-on-green.yml`: evaluates current receipts and checks on `workflow_run` and other trusted
  wakeups; separately scoped App tokens land a merge and remove stale `reviewed` hints.
- `dependabot-automerge.yml`: after the first `CI` pull-request run completes, verifies and
  captures the current Dependabot head and base, then runs the guard before issuing a receipt.
- `deploy-gate.yml`: uses the CI App for a separately decided deploy-branch promotion.
- `staging-pin.yml`: checks the push sender against required `HEAD_AUTH_BOT_USER_ID`
  before checkout.
- `dependabot-alert-slack.yml`: optional security PR notification after the same `CI` completion;
  manual dispatch uses an App token scoped to read Dependabot alerts when configured.

Public Products that inherit these workflows do not need an Actions policy exception for
`pull_request_target`. Standard App, repository Actions secrets and variables still apply.
GitHub documents that [a `workflow_run` receiver can use secrets and write tokens](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflow_run)
even when the source run could not, including a Dependabot `pull_request` run. Keep credentials
in repository Actions secrets; do not copy them into Dependabot secrets for these workflows.

For a new Product, follow [the consumer contract](./product-consumer-contract.md) and [start-product playbook](./product-consumer-contract.md#day-0-checklist); configure the recommended target-only App, or an explicitly approved shared installation, with repository-level credentials rather than editing inherited Kit workflows. For rotation, generate a new key for that App, update every intended reader in the approved scope, verify the new mints under separately authorized conditions, then revoke the old key. A partial or unverified rotation is not complete.

For an authorized smoke exercise, record the PR and exact head, independent review, applicable green checks, selected receipt, run and observed mint/merge outcome without exposing secrets. A skipped mint is not a successful mint; a successful mint alone proves neither authorization nor live enforcement. No smoke exercise is performed by this runbook.

## Merge residual (GitHub Free private)

The maintained merge gate uses an authenticated receipt bound to the repository, PR and exact head, not a `reviewed` or `deps-automerge` label. Dependabot receipts also bind the evaluated base SHA. See [CI App setup](#reviewed-head-authorization) and [the guard](#auto-merge-guard).

On GitHub Free private, `merge-on-green` is **process**, not branch protection: no required checks or reviewers are implied.

Anyone with **write** (or admin) can:

- merge a PR in the UI / `gh pr merge` without the receipt and without waiting for `ci` + TruffleHog;
- push directly to `main`.

On trusted wakeups, the gate requires an open, mergeable, non-draft PR and a valid receipt.
The gate ignores proven conditional withdrawals of superseded receipts, including failed publication.
Other withdrawals deny both lanes. Invalid scope, issuer, record, predecessor, duplicate ID or
missing edit or association proof holds. A confirmed withdrawal requires fresh admission.
The reviewed lane also holds a receipt that is not
strictly newer than a reopen or head lifecycle change in the PR's GitHub timeline.

Initial evaluation checks admission before quality. An unadmitted PR is reported with its authorization reason; its quality is **not evaluated**, not green. An admitted PR receives the complete quality assessment. Default-ref dispatch still scans eligible open PRs; its configured-App mint diagnostic does not bypass admission or quality.

**Kit** evidence requires successful required CI and secret-scan checks; neither `neutral` nor `skipped` satisfies a required check. CI names match `ci`, `validate-full` or `lint-typecheck-test` case-insensitively; secret-scan names contain `TruffleHog` or `Secret scan`, case-insensitively. A Product check containing a secret substring is also required, not optional. Other checks may conclude `success`, `neutral` or `skipped`; pending or failing current evidence holds. The combined commit status must be `success` when present.

Listed check evidence seeds the Kit freshness assessment: it consults producers whose own suites are listed and proven same-PR producers of any listed workflow, not every run merely sharing a workflow ID. GitHub's explicit `latest` check-run listing can still retain checks from distinct suites. A rerun of an already-listed suite uses its latest exact attempt. Across different runs, replacement is limited to `pull_request` runs whose immutable workflow ID, event, head repository, head branch and SHA match the assessed PR. A complete all-state source-head PR listing with fewer than 100 results must prove that only that PR ever used the head, and the filtered PR timeline must show no manual base change, base deletion or automatic base relink. Current run-to-PR associations are not execution provenance.

For a listed workflow, the latest proven same-PR run's exact-attempt jobs count even before its own suite appears in the check snapshot: completed successful jobs can satisfy required success, while pending or nonpassing evidence holds. Independent or unproven contexts contribute only once their own suite has listed checks. An older suite's raw check is removed only when its job ID is proven to belong to that same suite and the replacement is proven by exact-attempt job membership. Unmatched, custom, foreign and null-App checks remain authoritative. Of the gate's own checks, only the `merge-on-green` self job is excluded. A second complete head-run listing checks for changes across all other runs. Pending, failed or no-job evidence and new activity observed during that read can hold a PR. Malformed or partial API evidence, failed proof reads and exceeded caps are unreadable failures.

When branch history or a base-change event proves distinct contexts, the runs stay independent even if a newer run on the same head succeeds. Independently listed unrelated activity at that head can hold the candidate; an older skipped required check may also remain a hold. A rerun of the original draft run reuses its draft payload and cannot clear a skipped draft check. Inspect the actual context and proof first; a fork alone is not a hold, though unknown immutable head or history evidence is treated conservatively.

**Workaround, when appropriate:** a new head with canonical CI and normal fresh admission can reset the head's check evidence. This costs another CI run and review; it is containment, not a root correction or durable protection from recurrence. Never override or relabel the result, or waive required-check success.

The separate **Product** rule resolves the live base, reads Product declarations at immutable base and head, and requires each declared workflow's latest matching head run and exact-attempt jobs to succeed, with a post-job run re-read. Missing or invalid head declarations and skipped Product evidence hold.

Landing rechecks quality and the exact receipt, then rereads the PR immediately before the head-pinned merge. Reviewed checks the timeline before that PR read; Dependabot also resolves the live base. `merge-on-green-repository` serializes merges. Reads use `GITHUB_TOKEN`; a scoped App token merges.

A merge `409` is a stale hold; a PR in a GitHub stack is held, never unstacked, and its warning names the stack and the recovery steps. Other merge errors are `unreadable`. Each turns the run red; the loop continues.

The final read shortens the interval but is not atomic. GitHub conditions merge on the head, not the target. An outside writer can still retarget the PR or advance the base before merge. Older workflows may omit guards. GitHub stores comments, not an immutable ledger. The reviewed lane relies on the timeline and explicit withdrawal. Local tests do not prove hosted delivery or configuration.

Where repository rulesets are available, the operator can add the [CI App-only bypass ruleset](#optional-main-ruleset) without replacing this gate. It restricts updates to the bypass actor, requires PRs and named `ci` and `TruffleHog` checks for non-bypass actors, and blocks force pushes and deletion. On the pull-request path the App bypasses the entire ruleset, including checks and PR requirements; the retained gate, App credentials and trusted workflow provenance therefore remain essential. Neither the ruleset nor this documentation proves configuration or closes the separate races and trusted-principal risks above. Free private repositories without available protection retain the writer bypass described above.

## Merge wakeup contract

A wakeup is an eligibility hint, never admission or evidence that a check passed. Every evaluation scans eligible open PRs, even when the payload names an old head, has no PR association or prioritizes another PR. The scan can merge another independently authorized, currently green PR.

- Successful `CI` or `Product CI` completions, including reruns, wake the gate. Other
  conclusions skip it before runner allocation. PR runs remain eligible with an empty PR list.
- A created receipt or withdrawal comment can wake evaluation. Its prefix is only a filter;
  the comment, issuer and PR association are read from the API.
- A head or base change is reconsidered on a successful CI completion, integration-branch
  push or another trusted wakeup. No direct label or base-edit trigger remains. Labels do not
  authorize a merge. A base edit without a new run waits for a wakeup or authorized dispatch;
  an old Dependabot base SHA is held.
- A stale `reviewed` hint can be removed after a fresh receipt read. Cleanup neither writes a
  withdrawal nor determines admission.
- A status event wakes evaluation. An authorized default-ref dispatch scans all eligible PRs
  and retains the App mint diagnostic even without candidates.

Pre-runner filters still skip ordinary comments and off-default dispatch. A same-repository
completion that is neither a PR run nor a dispatch still skips when it has an explicit empty
PR list. Draft-to-ready relies on CI completion.

If another check finishes after both `CI` and `Product CI` while the receipt already exists,
its completion does not wake the gate. The PR waits for another wakeup, such as a push to
`main` or `staging`, a receipt comment or a status event, or an authorized default-ref
dispatch. A wakeup before that check completes can hold the PR without a later rescan.

Completion skips preflight. A skipped completion no longer rescans after a
transient hold; a PR whose head is also the tip of a PR-less branch or tag waits
for another wakeup or dispatch if that ref's push run ends last. Otherwise one
runner checks out the receiver's default branch by its full branch ref, never
the source run's head. Policy, evaluation and landing use that single revision.
Other evaluation wakeups require successful, eligible preflight and reuse its
checkout SHA.

The root `actions-pin:check` rejects `pull_request_target` in live workflow declarations.
No exception is in use, including for public Products. An exception would require an accepted
ADR and an explicit checker change. This is a static policy check, not hosted trigger proof.

GitHub's [workflow name matching docs][workflow-names] describe the workflow-name filter.
Still, [event suppression and chain limits][workflow-events]
(including suppression for `GITHUB_TOKEN`) make delivery non-universal. Do not
rely on a producer already two `workflow_run` levels deep; recover via separately
authorized default-ref dispatch. One repository-wide concurrency group allows
one running and at most one pending evaluation. Later wakeups may replace the
pending job without canceling the running job; the survivor reads current state.
This is not durable FIFO.

[workflow-names]: https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#onworkflow_runworkflows
[workflow-events]: https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows

The filter is not proof of universal delivery, failure behavior, Product authorization, merge safety or net savings. Preserve the chain and suppression limits above and use the separately authorized recovery path when needed.

Avoided runner allocations and added read-only evaluations are separate costs. Each full assessment uses two complete head-run listings and job pages for latest runs and observed older suites; when at least two candidate PR runs need provenance, it also reads one REST source-head listing and one GraphQL timeline. Landing assesses afresh without a shared cache. No net savings is established without measurement.

One single-page replay with six runs and an empty authorization scaffold used
25 calls: one REST open-PR listing plus 23 REST and one GraphQL for the PR.
Admission-first rejection used about six REST calls plus comment proof and pages.
An admitted PR pays for quality reads on top of admission even if quality fails
early. Rough REST model for this fixture: listing + `6U + 23A + 23L` (unadmitted
assessments, admitted full assessments, landing reassessments). History, Product
declarations and pagination vary; this is not a capacity guarantee. GraphQL
costs points, not a fixed request equivalent.

The primary [`GITHUB_TOKEN` REST limit][rest-limit] is 1,000 requests/hour per
repository across workflows; Enterprise Cloud limits differ. GraphQL uses a
separate points budget. A rate-limit error (e.g. 403 with zero remaining or
secondary 429) can hold merges and affect other workflows. Assess capacity
before admissions or rollout. On the first such error or budget overrun, hold
new admissions and seek approved containment or rollback. Rollback must retain
admission, revocation and required-check success; older skipped-permissive
behavior is unsafe. Disabling automation or limiting wakeups is a separately
authorized **mitigation**; lost wakeups require manual recovery.

[rest-limit]: https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api

Local replays show decisions from a surviving wakeup, not hosted delivery,
concurrency or configuration. After landing a workflow change, confirm over real runs
that a moved head holds and its stale hint clears, a qualifying Dependabot PR lands
through its lane, and the optional Slack path delivers an alert or a manual snapshot.
Status recovery and default-ref dispatch also require hosted verification.

Pilot single-branch first, then staging/main. Require two to three ordinary
successful merge-and-promotion cycles per pilot. Exercise admission or the final
required check arriving last, coalesced completions, reruns and holds for red
or missing checks. `Deploy gate` still requires exact push SHA proofs. Stop on an
attributable missed wakeup or promotion without required proofs. Record runner
minutes and latency; this sample does not establish a p95.

**Secret scan: why it runs TruffleHog twice (do not collapse it back)**

`--only-verified` keeps the generic detectors quiet by reporting only what TruffleHog could
confirm against the issuing provider's API. A `sk_` key **this kit mints itself** has no such
provider, so it is always an _unverified_ finding — and that flag discards it **silently**.

Length-anchor fixtures live in [`scripts/kit/trufflehog-detectors.yaml`](../../scripts/kit/trufflehog-detectors.yaml); the custom detector pass must run without `--only-verified`.

| Invocation                                                     | Result                                               |
| -------------------------------------------------------------- | ---------------------------------------------------- |
| `--only-verified` (generic pass)                               | `unverified_secrets: 0` → **exit 0, the key passes** |
| `--config=scripts/kit/trufflehog-detectors.yaml`, no such flag | `unverified_secrets: 1` → exit 183                   |
| same config over the whole repo                                | `unverified_secrets: 0` → no false positives         |

The scan refuses to start unless the Kit detector config is a regular file, in both modes.
Keep `--only-verified` on the generic pass only: adding it to the separate Kit pass hides
Kit findings. `--assert-pin` checks the pin without running either pass.

Scope: both passes are **diff-scoped** (PR base…head; locally, commits after the origin base).
A secret force-pushed out of that window, or committed before the gates existed, is **not**
scanned — full-history job dropped (budget). Force-push on the current ref falls back to a
full scan of that run. `sk_<48hex>Z` is detected, `sk_<49hex>` is not. Rationale + regex:
[`scripts/kit/trufflehog-detectors.yaml`](../../scripts/kit/trufflehog-detectors.yaml).

**Shared local and CI scan.** `scripts/kit/trufflehog-check.ts` uses a repo-pinned binary
(`.cache/trufflehog/<ver>/`, never `PATH`) and `--no-update` to prevent self-replacement
(Roxabi/roxabi-boilerplate-cf#261). CI runs `--commits-only` with explicit ranges. The script
rejects TruffleHog action `uses:` entries (the action's walk can miss commits) and writes each
introduced patch for both passes.

A failed pass exits 183; see scan output. Earlier setup errors can exit 1. The gate owns the
scanner's TMPDIR. SIGKILL to the gate bypasses cleanup and can leave that directory and the
isolated subprocess behind.

**Publication text review.** The selected control is semantic review of every final outgoing title, body and comment part, with existing-tool scanning as an additional best-effort check. TruffleHog and Gitleaks may silently skip text classified as a file format; a clean exit is not complete-byte coverage or a confidentiality proof. No mandatory publisher gate, native adapter, scanner provisioning command or new scanner dependency is provided. The TruffleHog commit/staged gate above remains unchanged.

The existing publishers remain the owners. Direct `gh` and browser writes are not intercepted; customer data without recognizable credentials, attachments and linked content require semantic review. Forms and checklists are reminders, not enforcement. GitHub scanning is detection after publication. See [CONTRIBUTING](../../CONTRIBUTING.md#public-safe-publication).

**Independent-lineage continuity.** The existing `test:dogfood-zero-edit` integration also exercises direct and legacy-mediated Products joining an independent public Kit root, then receiving an ordinary next upgrade. It checks actual identity/zero-edit/stack behavior, refusal of a fetched-but-unmerged pin, preservation of Product/exception/applied-migration records and absence of private ancestry in the public parent. These synthetic fixtures do not prove a final exported candidate, a real Product migration or hosted settings.

## Supply chain

Dependabot version updates use `package-ecosystem: bun` and text `bun.lock`. GitHub has no native Bun security-update pull requests. Keep alerts enabled. `package-ecosystem: npm` does not own `bun.lock`.

Ownership follows the manifest path. The Kit owns the root, `packages/*`, Example Apps and inherited workflow pins. A Product owns `apps/<product>-*`. Review the whole lock diff. Do not copy the Kit lock over Product resolutions.

A `wrangler` bump stays withheld (`REGENERATE_TYPES`) until a maintainer branch from the base runs `bun run types` in every Worker App that commits `worker-configuration.d.ts`. Do not run `bunx --bun wrangler types`. Version updates of `trufflesecurity/trufflehog` are ignored; the pin source is `config/kit/trufflehog.version`.

If a Bun updater drops lock metadata, withdraw any live grant, rebase on `main`, and regenerate `bun.lock` from the base lock. `lock-provenance:check` requires an explicit `trustedDependencies` array in `package.json`.

### Automatic authorization

- The existing native or manual review admission issues a head-bound reviewed receipt; `reviewed` and `deps-automerge` labels are only hints, not authorization.
- Machine admission requires configured numeric IDs and verified Dependabot patch/minor commits. No majors or `wrangler` bumps. A human reviews session cookie signing and `getSession` for `better-auth` and `@better-auth/*`, including mixed updates.
- Automatic admission reads the ownership policy from the same trusted checkout as the guard code
  and the Product identity at captured merge-base, base and head. A protected manifest or inherited
  workflow change in a Product is withheld, even if zero-edit has an active exception. Product-owned
  workflow pin changes retain the action integrity checks; unclassified workflow names are withheld.
  Unreadable policy, ambiguous identity or identity transitions withhold rather than granting
  authorization. After an upstream merge changes the marker, open Dependabot PRs need a rebase and
  fresh evaluation.
- Dependabot Auto-merge wakes on the first attempt of a completed `CI` `pull_request` run. The
  receiver rereads the source run, identifies one same-repository PR for its branch, and verifies
  the current head and numeric Dependabot author. An advanced head or ambiguous PR association
  cannot issue a receipt. The base is the one read and verified at capture, not a workflow payload
  field. No source-run files are used.
- The workflow records a withdrawal against that scope before running the guard. If the scope
  or predecessor changes before publication, the run cannot grant. A new head or a changed
  Dependabot baseline needs a fresh first-attempt CI wakeup; rerunning the old CI attempt is
  not a substitute. Merge on Green independently requires current green checks.
- Selection uses the newest authenticated record over the whole PR stream, not a label or a filtered matching head. See [CI App setup](#reviewed-head-authorization) for issuer, predecessor, edit-proof and failure rules.

### Install-time layers

Both are in the tree, so they bind every install path (CI, Workers Builds, worktrees, an agent's `bun add`).

- **Age gate:** [`bunfig.toml`](../../bunfig.toml) sets `[install] minimumReleaseAge = 259200`
  (3 d = Dependabot `cooldown`). Ordinary resolutions gate versions under 3 d when publish
  timestamps exist: `bun add`, `bun update`, non-frozen `bun install`. Bun's
  [stability check](https://bun.com/docs/pm/cli/install#minimum-release-age) skips rapid-fix
  pairs outside the gate. Older versions and exact exemptions pass.
- **Install-script lockdown:** `package.json` `trustedDependencies: []` blocks dependency `preinstall`, `install` and `postinstall`. The field **replaces** Bun's [built-in allow list](https://bun.com/docs/pm/lifecycle#behavior-of-the-trustedDependencies-field); `[]` means none. It does not block code run by importing or executing a package.

Pinned Bun 1.4.5 does not re-check locked versions (1.4.0 did). Lock reproduction keeps
`--minimum-release-age 0` as a guard, not for new resolutions. `bun audit fix` can install a young
fix: review the resulting lock. Native dependencies needing install scripts go in the kit `package.json`
`trustedDependencies` and `config/kit/lock-policy.json`, reason in the PR; products
promote them.

#### Young-version exemptions

Exempt security fixes or explicit operator decisions recorded in the PR.
Review young versions, including transitives; exempt only exact `name@version`
entries, e.g. `@scope/package@1.2.3` or `package@1.2.3-beta.1`. Bare names, ranges, tags,
`||` lists and malformed entries are forbidden. Ordinary resolutions gate unlisted young versions
when publish timestamps exist.

The PR records the exact list including transitives, why the change cannot wait, and when each
version passes the three-day gate. The Kit lists each entry, reason and `Refs:` beside it, in
`bunfig.toml`; a Product never edits it and uses `config/product/lock-policy.json`, then resolves
with Bun's one-shot `--minimum-release-age-excludes` flag. Both keys are
`minimumReleaseAgeExcludes`, checked offline. `lock-provenance:check` accepts either list and
refuses dropping the last exemption of a young locked version. Kit rows never wait in a Product.

Never use `--minimum-release-age 0` for new resolutions: it disables the gate for the entire
resolution, including transitives. The dependency guard's `TOO_YOUNG` finding still requires
appropriate review and authorization; an exemption is not automatic admission.

### Auto-merge guard

[`scripts/kit/check-deps-guard.ts`](../../scripts/kit/check-deps-guard.ts) (rules in
`scripts/kit/deps-guard/`) judges an immutable captured PR snapshot. Human mode exits `0` PASS, `2`
WITHHOLD or `1` error. Machine `--pr-evaluate` emits a bounded JSON verdict with the captured
identity and exits `0` for either ALLOW or WITHHOLD, `1` on error. Self-test:
`bun run test:deps-guard` (recorded fixtures, no network, part of `validate:tooling`, not `validate:full`). Manual examples:

```bash
bun run deps-guard -- --repo OWNER/REPO --pr <N> --repository-id <ID> --pull-request-id <ID> --head <SHA> --base <SHA> --base-ref <REF>
bun run deps-guard -- --base-lock old/bun.lock --head-lock new/bun.lock
```

PR mode requires a read token and the captured repository, PR, head and base identity; lock-only
mode checks npm rules and cannot authorize a PR. The read-only guard runs trusted captured
default-branch code and reads immutable comparison and content data, with verified commit metadata;
it does not execute PR-head code. Comparison pagination failures and the 300-file comparison cap
hold. The clean publication job accepts only an ALLOW result bound to that captured snapshot and
rechecks scope and predecessor. WITHHOLD, cancellation, malformed result or error cannot issue a
grant; the separate `<!-- kit-deps-guard -->` report comment is not admission. Remediation still
needs the appropriate existing admission, review and CI.

| Code                                                | Fires when                                                                                                                                           | Catches                                                                                  |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `PROVENANCE_DOWNGRADE`                              | previous version had `dist.attestations`, the new one has none                                                                                       | publish from a stolen token instead of the CI pipeline                                   |
| `PUBLISHER_CHANGE`                                  | previous `_npmUser.name` existed and differs (including removal), or both OIDC configs exist and differ; same-repository provenance can clear it     | maintainer/account takeover, hand-off, publish from an unrelated repository              |
| `NEW_INSTALL_SCRIPT` / `NEW_PACKAGE_INSTALL_SCRIPT` | a `preinstall`/`install`/`postinstall` absent from (or different in) the previous version, or in a package new to the lock                           | worm-style install payloads (also blocked at install by `trustedDependencies: []`)       |
| `TOO_YOUNG`                                         | published < cooldown ago (`bunfig.toml` value); `lock-provenance:check` also refuses a young version new to the lock on every PR                     | an update prepared outside the version scheduler, including a manual Bun security fix    |
| `NON_REGISTRY`                                      | git / github / tarball / file / non-default-registry resolution; the Root gate refuses it on every PR unless `lock-policy.json` lists it             | dependency swapped for an unreviewed source                                              |
| `INTEGRITY_CHANGED`                                 | same `name@version`, different integrity; `lock-provenance:check` refuses any new or changed row whose integrity is not the registry's               | tarball replaced under a fixed version                                                   |
| `ADVISORY`                                          | a bulk advisory matches the head version but not the selected previous version (or there is no previous version)                                     | vulnerability newly introduced by the change                                             |
| `METADATA_UNAVAILABLE`                              | the registry has no record of the version, its publish time, or the previous version                                                                 | fail closed                                                                              |
| `REGENERATE_TYPES`                                  | `wrangler` changed                                                                                                                                   | see above                                                                                |
| `ACTION_IMPOSTOR`                                   | a new pinned action SHA is not on the action repo's default branch (GitHub `compare` = behind/identical) and is not the commit of its `# vX.Y.Z` tag | fork-network impostor commit that resolves under the parent repo's URL                   |
| `ACTION_UNPINNED`                                   | a new `uses:` ref is not a 40-hex SHA                                                                                                                | floating ref sneaking in                                                                 |
| `WORKFLOW_BEYOND_PINS`                              | a touched workflow differs from base in anything but `uses:` pins                                                                                    | an actions PR smuggling a `run:` step                                                    |
| `FOREIGN_COMMIT`                                    | a PR commit is not authored by `dependabot[bot]`, committed by `web-flow`, GitHub-verified; or the PR author is not Dependabot                       | a human push onto the branch (RED-05)                                                    |
| `UNEXPECTED_FILE`                                   | a changed file is not `bun.lock`, a `package.json` or a workflow; or nothing verifiable changed                                                      | a bump PR carrying source changes                                                        |
| `KIT_PATH`                                          | a changed path is Kit-protected in a Product                                                                                                         | a root/Package/Example App manifest or inherited workflow pin updated on the wrong owner |
| `OWNERSHIP_UNAVAILABLE`                             | immutable policy or repository/Product identity is missing, malformed, unreadable or changes across the evaluated revisions                          | automatic admission without ownership evidence                                           |

For `PUBLISHER_CHANGE`, the new version's npm provenance must name the same SLSA source repository
as the previous version's own attestation, or its packument `repository` field if it has none
(`host/owner/repo`, case-insensitive). The reason distinguishes missing provenance, provenance from
another repository, an unresolvable previous repository, and an unreadable attestation (fetch
error, fail closed). An accepted change is listed under `checked`.

The npm rules compare `bun.lock` at the PR head with the merge base. They judge each `name@version`
new to the lock once, direct or transitive, and separately flag changed integrity for an existing ID.
The previous version is the highest lower registry version of the same name in the base, or the
highest registry version there if none is lower. The general diff ignores removals and relocations
of an identical ID and integrity; the Better Auth rule separately checks additions, removals and
name or version changes at each lock key.

#### Residual — what no layer here catches

Malicious code in an ordinary file, published by the usual maintainer, with provenance, under the
same publisher, with no install script, and still undetected after the 3-day cooldown. Only content
scanning sees that. **Optional, human setup, not done by this repo:** install the
[Socket.dev GitHub app](https://github.com/apps/socket-security) (or an equivalent) on the
repository; it comments on dependency diffs with behavioural findings, independent of this guard.
Also unmitigated: a compromised GitHub account of an action's maintainer pushing to the default
branch (the SHA is then "on the default branch"); the 3-day cooldown is the only net there.

## Debt and size exemptions

In `.ts` and `.tsx` under `apps/` and `packages/` (not `.d.ts`), each `biome-ignore`, `@ts-expect-error` and `@ts-ignore` must carry `DEBT:<slug>` after the reason (`—`, `-` or `--`, then optional space, then `DEBT:`). The slug matches `[a-z0-9]+(-[a-z0-9]+)*`. Untagged markers fail (`DEBT_UNTAGGED_MODE`, default `fail`). Expiry warns (`DEBT_EXPIRY_MODE`, default `warn`; `DEBT_EXPIRY_MONTHS`, default 6). A marker is stale when the file's last commit is older than that window and the first 160 characters have no `DEBT:<slug> #<N>` pin (1–6 digits). The pin is a permanent expiry exemption. A required Git lookup failure blocks. `validate:full` uses checkout defaults and ignores inherited debt-policy overrides.

File length (`scripts/kit/check_file_length.ts`, default 300 raw lines, tests excluded) and folder size (`scripts/kit/check_folder_size.ts`, `QG_FOLDER_MAX` default 40 direct `.ts`/`.tsx` children) read `config/kit/file_exemptions.txt` and `config/kit/folder_exemptions.txt`, plus the Product copies under `config/product/`. Format: `<path>  # <N> …`. `N` is a cap: growth past it fails. Prefer splitting over raising the cap.

## D1 round-trip ceilings

Every authenticated Example and Starter API route has a tested D1 round-trip ceiling on the real HTTP App. Lower the ceiling in the same change that removes calls. [`countD1RoundTrips`](../../packages/db/README.md) from `@kit/db/testing` counts each `first`, `all`, `run`, `raw`, `exec` or `batch` once. `prepare` and `bind` do not count. A Product App records its own ceilings.
