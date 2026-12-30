# Testing

## Ops model — local first, CI guardrail

```text
Developer / agent workstation
  pre-commit  → Biome (staged, read-only)
  pre-push    → Kit scripts in .lefthook/pre-push/ (run on each push)
         ↓
  push only when green locally
         ↓
GitHub CI     → same applicable gates    # guardrail only
         ↓
merge-on-green (current exact-head authorization receipt + checks)
```

Run `bun run fix:staged` for safe Biome fixes, then review and stage them. Partially
staged files stop the command. `test:lefthook-deletes` covers the hook and command.
Pre-push guards against edits after the hook's last read.

| Layer                               | Role                                                                                                    | Cost expectation                             |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| **Lefthook pre-push**               | Local Root gate: `validate:full` and applicable tooling                                                 | Accept wall-clock; fix here                  |
| **CI** (`ci`)                       | Hosted Root gate: Kit and Product quality with applicable tooling evidence                              | Should be green if pre-push ran              |
| **Product CI** (`product-validate`) | Deployment builds and Product guards via the [Product script](../templates/product-validate.example.sh) | Product repos only; no duplicate Root checks |
| **Secret scan**                     | Orthogonal security                                                                                     | Always — two passes, see below               |

Local Tooling selection requires advertised `main`, locally ancestral bases and authenticated
`gh` proof of one same-origin PR against `main` or `staging`. A non-HEAD push is refused.
New branches, forks, missing objects and uncertainty keep Tooling; CI selects independently.
Kit pushes to `main` run Tooling. The selector logs why and detects literal, not indirect test
references; declare indirect inputs in the selector.

Product pre-push runs Tooling for exceptions or Product config, manifest or `bun.lock` changes
unless a verified PR narrows it under [ADR-0024 D5](../architecture/adr/0024-root-single-quality-gate.md#d5--producers-join-and-adr-0023);
only relevant Product App manifest keys run the lane.
Kit CI packs `validate:tooling` into four weighted shards. Product CI uses
`validate:full -- --product-contract` to plan, run and join two shards without the Kit weights.
Both run two tasks per VM. An empty shard or invalid plan fails `ci`.
Product shards run the [live probes](#live-product-probes), plus `test:merge-gate` and
`test:dependabot-alert-slack` unless the PR qualifies for `product-compat`.
Product pushes to `main` and `staging` skip Tooling. The join recomputes the expected tasks
and checks each receipt against the recipe, checkout, run, attempt and runner.

Kit CI selects the all-omitted Product outer proof independently of Tooling (ADR-0024 D5). The proof's files and `kit:outer-proof` are `kit_only` entries and are absent from a Product.
Documentation-only Kit changes skip both; `doc:check` still runs in Root core. Other pull requests
outside the proof's paths run only its Core shard, inside Root core (25 to 39 s). The outer proof
checks discovery and joins synthetic Core, partition and Tooling receipts. Its two Tooling shards
also run each [opt-in capability suite](#opt-in-capability-suites) once, without a receipt: a
failing suite fails its shard. The normal Kit join still requires the Package coverage receipts.

### Live Product probes

`productCompatToolingTasks` in `scripts/kit/root-gate-product-probes.ts` is the only list of live
probes: five Better Auth groups and the 16 below. Each row is one change that made the passing probe
fail (go-silex/unkillable-kit#937), not everything it catches.

| Probe                       | Live input changed                                       | Failure caught                                   |
| --------------------------- | -------------------------------------------------------- | ------------------------------------------------ |
| `test:lock-ranges`          | Root `lock-ranges:check` command without `--no-env-file` | A tree `.env` can redirect the check             |
| `test:lock-provenance`      | Kit lock provenance scanner that never refuses           | Refusal cases no longer refused                  |
| `test:typecheck-gate`       | Product App `typecheck` without `--no-script`            | Unsafe checker command                           |
| `test:vitest-cache`         | `turbo.jsonc` without `GITHUB_ACTIONS`                   | Incomplete test environment                      |
| `test:knip-config`          | Installed Knip executable absent                         | Incomplete install                               |
| `test:cf-builds`            | Kit Bun version guard that always succeeds               | Wrong Bun version accepted                       |
| `test:lefthook-deletes`     | Installed Lefthook executable absent                     | Hooks cannot run                                 |
| `test:falsify`              | Vitest absent from the auth package install              | No healthy baseline                              |
| `test:biome-strict`         | Installed Biome without its schema                       | Broken `biome.json` contract                     |
| `test:deps-guard`           | `bunfig.toml` release age                                | Differs from the Dependabot cooldown             |
| `test:release-age-excludes` | Kit exemption scanner that always succeeds               | Invalid exemptions such as `pkg@latest` accepted |
| `test:gallery`              | Carried App maintenance worker file absent               | Gallery cannot load the App                      |
| `test:stack-contract`       | YAML parser absent from the flows package install        | Contract cannot be read                          |
| `test:doc-hygiene`          | Installed commitlint executable absent                   | Reference check cannot run                       |
| `test:bun-version`          | Kit version scanner that always succeeds                 | Duplicate Bun version accepted                   |
| `test:ci-preflight`         | Inheritance pin naming an unknown Kit commit             | Live preflight refuses                           |

For `test:lock-provenance`, `test:cf-builds`, `test:release-age-excludes` and `test:bun-version` the
change is in Kit code: the row does not show that a Product change can make the probe fail. No row
proves overlap with `validate:full`; removing a probe needs an equivalent failing case there.

`better-auth:check` in `validate:full` refuses a Product App that resolves another Better Auth version
than the lock. `test:root-gate-better-auth:resolution` builds a synthetic App and does not see that
drift; it fails when the Kit auth package cannot resolve Better Auth. Neither replaces the other.

### Opt-in capability suites

Hosted Product CI does not run the five suites of the optional release and deployment capabilities.
They stay in the inherited checkout until go-silex/unkillable-kit#885 moves the capabilities to
templates. A Product that uses one runs its suites from its own validation script, such as
`scripts/product/validate.sh`, after the frozen install:

| Capability                       | Command                                                    |
| -------------------------------- | ---------------------------------------------------------- |
| Release preparation              | `bun run test:release-prepare`                             |
| Deployment promotion and staging | `bun run test:promote-deploy` · `bun run test:pin-staging` |
| Deployment verification          | `bun run test:deploy-verify`                               |
| Production alerts                | `bun run test:production-alerts`                           |

A failing command fails `product-validate` under `set -e`. The Kit runs the same commands in its own
CI and, in an all-omitted Product checkout, in the outer proof. A Product push that selects the
tooling lane also runs all five locally, whether or not the Product has a validation script.

### CI runtime budget

Quality jobs and `ci` are cancelled at eight minutes; the target stays 300 seconds. `ci` ends with one warning for each job of the run that lasted longer, itself and cancelled jobs included, and the warning never changes the verdict. A warning is the signal to shorten that job before it reaches the cut-off. For coverage, raise the App's part count (up to 8, one per test file) or recalibrate the weights; at that ceiling, shorten or split the slowest test files. These timeouts neither prove the budget nor change Product timeouts. Root `package.json` owns the gate. Never remove controls, lower floors or weaken isolation to meet the budget.

The Kit plan refuses over 20 jobs, GitHub Free's organization-wide concurrency limit; Products are exempt.

Measurement includes queueing, checkout, install, controls, reports, artifacts, receipts, join and cleanup. Cancellation, `always()` and cleanup can outlive timeouts; only hosted job and workflow timestamps with complete success prove ≤300 seconds.

After each completed `CI` attempt, the `ci-duration` job of the Merge on Green workflow reports its
whole duration, and warns once past 300 seconds even when every job is shorter. It uses the start and
end times GitHub sends with the completion, so queueing, join and cleanup count; the wait before a
rerun does not. Look for the warning in the Merge on Green run, not in the `CI` run. Failed and
cancelled attempts are reported but never as within the target. Neither are reruns, which can reuse
earlier jobs. A missing time gives a notice.
The job has no permission and appears as a second `merge-on-green` check, the one name the gate
ignores, so it cannot hold a merge. Replaying Merge on Green does not report again. It costs one
short `ubuntu-slim` job per completed attempt, draft PR skips excepted. To read a duration by hand:

```bash
gh api repos/<owner>/<repo>/actions/runs/<run-id>/attempts/<attempt> \
  --jq '(.updated_at | fromdate) - (.run_started_at | fromdate)'
```

Record runner, cache and exit status. Distinguish cold task/transform caches from warm runs; a download hit is not a task hit. Kit and Product each need hosted proof.

See the [shared Vitest worker policy](../testing.md) for CI defaults and Product adoption.

The Bun coverage plan checks inheritance and zero-edit with full Git history before install or
matrix expansion. All producers depend on it; coverage uses Node. Final `ci` requires plan
success and relevant receipts. Product CI and Secret scan remain independent and blocking.

`test:dogfood-zero-edit` exercises canonical Product Dependabot configuration and Bun inheritance preflight. Ownership fixtures reject protected Product manifest edits and noncanonical/disabled configurations; dependency-admission fixtures check immutable Product identity, protected manifests and whole-lock supply-chain policy. These fixtures do not prove hosted Bun updater diffs, App-only shared-lock regeneration or runner savings.

Root alone owns lint, typecheck, Knip, license, file-length, folder-size, import boundaries and
coverage. Core runs on one VM and checks Product App discovery and enrollment; the
[consumer contract](../product-consumer-contract.md#root-and-product-ci) defines tiers and floors.

`--coverage-plan` and `--coverage-parts-plan` validate the full bar, then cover the selection.
Only PRs narrowed by ADR-0024 D4 omit Kit workspaces; Product workspaces always run.
Kit pushes, dispatch and ordinary local runs keep the full bar; Product push plans validate without running.
Local Product pre-push covers touched Apps and dependents (else all Product Apps) at full floors
([ADR-0024 D7](../architecture/adr/0024-root-single-quality-gate.md#d7--local-pre-push-product-coverage-narrowing)); uncertainty runs the full bar. Hosted CI stays authoritative.

Hosted Kit coverage groups target 75 s. To reproduce them locally, run
`TREE_ROLE=kit bun run validate:full -- --coverage-plan`. Product and standalone plans
target 90 s; unmeasured Product Apps default to 30 s.
Each runs native Vitest sequentially with its isolation, floors and
workers. Each selected partitioned App gets weighted or natively sharded parts, merge and
receipt. Local monolithic coverage is the reference
([ADR-0023](../architecture/adr/0023-ci-coverage-partitions.md)).

Each workspace emits a receipt; a failed member turns the group red without stopping later ones. Before the next run clears `coverage/`, its report moves to a workspace-qualified path; receipts and reports stay separate.

On Product pushes to `main` or `staging`, `ci` requires successful plan and Core, three
skipped coverage, partition and Tooling producers, and one valid current-run, current-attempt
Core receipt. This light proof does not establish coverage or Tooling success.
On Ready PRs, dispatch and Kit pushes, the join requires ADR-0024 coverage and Tooling evidence
with exact per-workspace receipt inventory and bindings. It accepts a skipped partition producer
only when the recomputed selection is empty, including on full events; ordinary coverage keeps
its PR-only empty-skip rule. Failed or cancelled producers do not pass.

The Kit-only partition-proof workflow, a `kit_only` file absent from Products, runs the reusable workflow with two parts of
`apps/mcp-example` on main pushes, dispatch and targeted PRs. Its isolated receipts cannot
authorize the Root join or replace repository adoption proof. The Kit keeps the proof.

Receipt binding detects stale, foreign or incomplete execution, not malicious trusted workflow changes. The pinned artifact downloader fails on digest mismatch; digest validation does not replace the receipt join.

Auth tests default to Node; files requiring a browser DOM opt in with `/** @vitest-environment happy-dom */`. The real forms renderer uses that environment, with explicit React Testing Library cleanup before the shared mock, global, environment, timer and storage restorers. Server tests retain their real behavior and per-file isolation; the coverage floors and test membership are unchanged.

Vitest 5.0.5 enables persistent transformed-module caching by default. A cold proof must control the resolved project cache directories and observed project compiler build caches, such as TypeScript `.tsbuildinfo`, before the complete gate starts, not just Turbo's task cache. Warming generated by steps inside that same cold-started gate is part of its measured work; a previously populated project cache is a different condition. This does not imply cold OS, tool, package or global Node caches.

### Merge residual (GitHub Free private)

The maintained merge gate uses an authenticated receipt bound to the repository, PR and exact head, not a `reviewed` or `deps-automerge` label. Dependabot receipts also bind the evaluated base SHA. See [CI App setup](.././ci-app-setup.md#reviewed-head-authorization) and [the guard](.././security-dependabot.md#auto-merge-guard).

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

Where repository rulesets are available, the operator can add the [base and update rulesets](.././ci-app-setup.md#optional-main-ruleset) around this gate without replacing it; that section states what each enforces and what stays with the gate. Neither the rulesets nor this documentation proves configuration or closes the separate races and trusted-principal risks above. Free private repositories without available protection retain the writer bypass described above.

### Merge wakeup contract

A wakeup is an eligibility hint, never admission or evidence that a check passed. Every evaluation scans eligible open PRs, even when the payload names an old head, has no PR association or prioritizes another PR. The scan can merge another independently authorized, currently green PR.

- Successful `CI`, `Product CI` or Kit-only `Kit browser E2E` completions, including reruns,
  wake the gate. Other conclusions skip it before runner allocation. PR runs remain eligible
  with an empty PR list.
- A created receipt or withdrawal comment can wake evaluation. Its prefix is only a filter;
  the comment, issuer and PR association are read from the API. A comment that fails this
  validation logs one fixed reason: `wrong-pr`, `not-a-receipt` or `untrusted-issuer`.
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
PR list. Draft-to-ready relies on one of those workflow completions.

If a check from any other workflow finishes last while the receipt already exists,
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

Length-anchor fixtures live in [`scripts/kit/trufflehog-detectors.yaml`](../../../scripts/kit/trufflehog-detectors.yaml); the custom detector pass must run without `--only-verified`.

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
[`scripts/kit/trufflehog-detectors.yaml`](../../../scripts/kit/trufflehog-detectors.yaml).

**Shared local and CI scan.** `scripts/kit/trufflehog-check.ts` uses a repo-pinned binary
(`.cache/trufflehog/<ver>/`, never `PATH`) and `--no-update` to prevent self-replacement
(Roxabi/roxabi-boilerplate-cf#261). CI runs `--commits-only` with explicit ranges. The script
rejects TruffleHog action `uses:` entries (the action's walk can miss commits) and writes each
introduced patch for both passes.

A failed pass exits 183; see scan output. Earlier setup errors can exit 1. The gate owns the
scanner's TMPDIR. SIGKILL to the gate bypasses cleanup and can leave that directory and the
isolated subprocess behind.

**Publication text review.** The selected control is semantic review of every final outgoing title, body and comment part, with existing-tool scanning as an additional best-effort check. TruffleHog and Gitleaks may silently skip text classified as a file format; a clean exit is not complete-byte coverage or a confidentiality proof. No mandatory publisher gate, native adapter, scanner provisioning command or new scanner dependency is provided. The TruffleHog commit/staged gate above remains unchanged.

The existing publishers remain the owners. Direct `gh` and browser writes are not intercepted; customer data without recognizable credentials, attachments and linked content require semantic review. Forms and checklists are reminders, not enforcement. GitHub scanning is detection after publication. See [CONTRIBUTING](../../../CONTRIBUTING.md#public-safe-publication).

**Independent-lineage continuity.** The existing `test:dogfood-zero-edit` integration also exercises direct and legacy-mediated Products joining an independent public Kit root, then receiving an ordinary next upgrade. It checks actual identity/zero-edit/stack behavior, refusal of a fetched-but-unmerged pin, preservation of Product/exception/applied-migration records and absence of private ancestry in the public parent. These synthetic fixtures do not prove a final exported candidate, a real Product migration or hosted settings.

### Commands

```bash
bun install                    # prepare → lefthook install if hooksPath unset (no dependency postinstall runs: trustedDependencies = [])

bun run validate               # short local loop (not an admission gate)
bun run zero-edit              # product must not diverge kit paths without exception (kit = config only)
bun run env:check              # schema ↔ .dev.vars.example (DX only)
bun run i18n:check             # messages contract (also in turbo test)
bun run license:check          # dependency SPDX allowlist: live scan + --self-test (UNKNOWN = warn)
bun run test:coverage          # floors + HTML under coverage/<pkg>/
bun run validate:full          # Root quality gate for Kit and Product workspaces

# Product artifacts and Product-only guards (after copying the templates):
# bash scripts/product/validate.sh
# See docs/kit/templates/product-validate.example.sh + product-ci.example.yml
```

### Product browser journeys

Copy [the optional workflow](../templates/product-e2e.example.yml) to `.github/workflows/product-e2e.yml`.
Set `working-directory` to your Web App, align the action pins with your live workflows and run
`bun run actions-pin:check` from Root. The copy runs on dispatch and non-draft PRs, not as a
required Kit check. Leave Root validation and `product-ci.yml` unchanged.

Declare `@playwright/test` in the Web App's dev dependencies and commit the updated lockfile.
Put journeys in `e2e/*.e2e.ts` and this `playwright.config.ts` in the Web App. Adapt the sibling
API path and readiness URLs. Each App supplies `dev:e2e`: the API starts on loopback with fresh
local data, and the Web App targets that API. Neither command needs production credentials.
Add `"playwright.config.ts"` and `"e2e"` to `include` in the Web App's `tsconfig.test.json`;
otherwise Root `tsconfig-orphans:check` rejects the new files.

```ts
import { defineConfig } from '@playwright/test'

const web = 'http://127.0.0.1:5173'
export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.e2e.ts',
  // Git and Biome ignore `reports/`; Playwright's default `test-results/` would fail Root lint.
  outputDir: './reports/playwright',
  use: { baseURL: web },
  webServer: [
    { command: 'bun run --cwd ../shop-api dev:e2e', url: 'http://127.0.0.1:8787/health' },
    { command: 'bun run dev:e2e', url: web },
  ],
})
```

Playwright waits for both servers and stops them after the run. From the Web App, run
`bunx --no-install playwright install chromium` once, then `bunx --no-install playwright test`.
Keep the journeys outside Vitest discovery. Do not start the Kit's Example Apps or repeat the
[Root checks](../architecture/adr/0024-root-single-quality-gate.md#d1--one-quality-producer).

### Non-negotiable local discipline

| Rule                            |                                                                                                                                                                                                                                                                |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Install hooks                   | `bun install` — prepare installs only if `core.hooksPath` unset; the lefthook **postinstall** (`install -f`, [lefthook#1475](https://github.com/evilmartians/lefthook/issues/1475)) does not run because `trustedDependencies` is `[]` (`lefthook.yml` header) |
| Hook bypass                     | `git push --no-verify` and `LEFTHOOK=0`: never for agents; humans only in an emergency, with the reason in the PR, never deny-upstream.                                                                                                                        |
| **Forbidden** product hook fork | A tracked Lefthook local overlay disabling kit hooks (ADR-0009 D3); undetected does not mean permitted                                                                                                                                                         |
| If pre-push is red              | Fix locally; do **not** “let CI tell us”                                                                                                                                                                                                                       |
| Docs-only changes               | Same hook policy; extract/banlist are cheap insurance                                                                                                                                                                                                          |

Rationale: on Free private, branch protection is weak; **local pre-push is the process substitute**. Making CI the only full suite trains bypass culture and burns minutes on avoidable red.

### `better-sqlite3` ABI (local red herring)

Memory D1 tests load native `better-sqlite3`. After a **Node major upgrade**, suites may fail with `NODE_MODULE_VERSION` mismatch (e.g. module built for 127, runtime wants 137). That is **not** a product regression until rebuild is tried:

```bash
npm rebuild better-sqlite3
bun run validate:full
```

Historical Goal 002 exit evidence recorded this ABI mismatch; that historical evidence file is no longer in this repository.

---
