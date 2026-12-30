---
title: 'ADR-0023 — CI coverage partitions for heavy Apps'
status: proposed
normative: false
date: 2026-11-14
amended: 2026-12-23
axial: false
related:
  - docs/kit/architecture/adr/0001-primary-axis-packages-compose-apps.md
  - docs/kit/architecture/adr/0009-kit-namespace-polarity-inheritance-marker.md
  - docs/kit/testing/ops-model.md
  - docs/kit/testing/coverage.md
  - docs/kit/testing/critical-path.md
  - docs/kit/product-consumer-contract.md
  - docs/kit/architecture/adr/0024-root-single-quality-gate.md
supersedes_notes: >
  2026-12-04: Aligned declaration loading, local execution, CI job grouping, partition retirement and per-part thresholds with the coverage runner.
  2026-12-08: Balanced part membership by versioned file durations, with native fallback and unchanged merge proof.
  2026-12-11: Packed unpartitioned Product Apps with Kit workspaces and made partition selection optional, with isolated hosted self-proof.
  2026-12-11: Allow five or six parts for a Product App and spell out the Product PR job budget (go-silex/unkillable-kit#633).
  2026-12-12: A part warns when it ends less than 25 % under its job timeout; the warning changes no outcome (go-silex/unkillable-kit#684).
  2026-12-16: Allow seven or eight parts for a Product App, cap the warning's advice at the accepted count and separate total from peak runnable jobs (go-silex/unkillable-kit#831).
  2026-12-23: Cancel quality jobs at eight minutes instead of five, keep 300 seconds as the target, and replace the part warning with one `ci` warning for every job over it (go-silex/unkillable-kit#958).
summary: 'CI coverage partitions for heavy Apps; full floors apply at merge'
---

# ADR-0023 — CI coverage partitions for heavy Apps

These rules grant no merge, deployment or Product adoption admission; each keeps its own review, proof and authorization.

## Context

The `ci` check must prove the whole quality DAG within 300 seconds, including every producer's queue, setup, installation, artifact and report handling, receipts, join and cleanup ([ops model](../../testing/ops-model.md#ci-runtime-budget)).
Before partitioning, the Coverage plan gave each App one dedicated job, so one App's single Vitest run could bound the whole DAG.
Paid or larger runners, removed tests, lowered floors and weakened per-file isolation are excluded.
Jobs are cancelled at eight minutes, not at the 300-second target: a five-minute timeout cancelled jobs whose checks had all passed, because the same work can take 1.7 times longer on another hosted runner (go-silex/unkillable-kit#958).
Hosted runs vary with the VM and the queue, and the cause of slow legs is not identified: this decision adds capacity and is not a causal fix.

## Decision

### D1 — Partition declarations

A partition declaration `apps/<name> <N>` asks CI to run that App's coverage as `N` parts, with `N` from 2 to 8.
Kit declarations live in the `COVERAGE_PARTITIONS` array of `scripts/kit/test-coverage.ts`.
Product declarations live in the Product-owned `config/product/coverage-partitions.txt`: one declaration per line, `#` comments allowed.
The coverage runner validates them whenever it resolves the discovered Coverage bar, including in local `validate:full`.
A malformed line, a workspace outside `apps/*`, a count outside 2 to 8, a duplicate (also across Kit and Product), a workspace outside the discovered Coverage bar or a Product line that names a Kit App fails.

A Product declaration names a Product App only, as [ADR-0024](./0024-root-single-quality-gate.md) D2 defines it: a pull request that [ADR-0024](./0024-root-single-quality-gate.md) D4 narrows omits Kit-owned workspaces from coverage, so a Product file must not change a Kit workspace's tier or partitions.
A line of `config/product/coverage-partitions.txt` that meets every other condition above is refused when it names a Kit App.
The Product tier file `config/product/coverage-order.txt` follows the same rule: a line with two fields and a known tier is refused when it names anything other than a Product App, before the duplicate and membership checks.
The coverage runner loads the Kit App roster before reading either Product declaration file, even when both files are absent, and stops if the roster cannot be loaded; only the standalone Kit order listing bypasses this load.
The Kit tiers and partition declarations in `scripts/kit/test-coverage.ts` take no ownership check.

The Kit declares no partitions. `apps/example-api` runs in the ordinary Coverage matrix (go-silex/unkillable-kit#639). A declaration is not required merely because an App is carried.
Every run validates the declarations; full coverage events exercise every selected declaration. The separate Kit-only self-proof in D7 exercises the reusable workflow independently.

### D2 — Two execution topologies, one bar

Local Root stays canonical.
`validate:full` runs every workspace, declared or not, as one monolithic coverage run under its complete configured floors. The coverage runner invokes `bunx vitest run --coverage` for non-Product workspaces and uses `scripts/kit/root-gate-coverage-floors.ts` under Node for Product Apps. The Root recipe body and step order are unchanged.
When a run includes `test:coverage`, Root validates the declarations before its first task and relays the coverage script's diagnostics if they are invalid. The coverage runner also validates them at execution.
Declarations never change local execution.

CI is the second topology for the same bar.
`--coverage-plan` packs selected unpartitioned workspaces under an estimated budget of 75 seconds per job in hosted Kit CI (`TREE_ROLE=kit`).
Product and standalone plans keep a 90-second budget per job. An unmeasured Product App has a 30-second default estimate; neither the estimate nor the packing role changes the Coverage bar.
`--coverage-parts-plan` emits one descriptor per selected partitioned App: `id` equal to `apps__<name>`, `workspace`, `count` and `indices`, the part indices 1 to `count`. The selected partition list may be empty.
The plans validate the full bar before selection and together cover the selected bar exactly once. A pull request that [ADR-0024](./0024-root-single-quality-gate.md) D4 narrows selects only Product workspaces; full-event plans select the full bar. Product pushes execute only the light proof in ADR-0024 D5.
When the topologies disagree, the local monolithic run is the reference.

### D3 — Parts produce RAW evidence, never a receipt

`scripts/kit/root-gate.ts` dispatches the part and merge modes, and `scripts/kit/root-gate-parts.ts` implements them.
`bun run validate:full -- --ci-coverage-part <workspace> <index>/<count> --raw <dir>` requires the declared count.
Declare no more parts than Vitest discovers test files. Each part checks discovery before
running its shard or writing RAW evidence; the no-install plan does not load Vitest.
The canonical Vitest runner receives `--shard=<index>/<count>`, the `default` and `blob`
reporters with the blob output path, and `0` for the four global thresholds.
For an App with valid versioned weights, a Kit sequencer receives the native discovered files,
orders them by descending weight with path ties, and assigns each to the least-loaded part,
breaking load ties by part index. Unknown files receive 1000 ms. The same tree gives the same
assignment locally and in CI. The Kit owns `config/kit/coverage-file-weights.json`; Products
may supply `config/product/coverage-file-weights.json` for their own declared Apps only.
Wrong-owner or undeclared App entries are refused; absent or invalid timing data for an App
falls back to the native Vitest shard. Removed file weights are ignored.
Neither weights nor the sequencer may add or remove a discovered file. The App configuration,
isolation, pool, `maxWorkers`, `include` and `exclude` remain unchanged; the silent-exclusion
check still applies. The merge independently proves the native file inventory.

A successful part writes one blob and the exclusive-create manifest `part-<index>-<count>.json`.
The manifest holds `version`, `kind`, `workspace`, `index`, `count`, the CI identity, `vitestVersion`, `blobSha256`, `exitCode` and `complete`.
A failed part writes no manifest and uploads nothing.
A part that runs past 300 seconds gets the same `ci` warning as any other job; the [ops model](../../testing/ops-model.md#ci-runtime-budget) owns that rule and the remedies.

This RAW evidence never authorizes and never enters the receipts directory.
It is uploaded as `coverage-raw-<run>-<attempt>-<workspace__>-<index>-of-<count>`, which the join's `root-coverage-<run>-<attempt>-*` receipt pattern cannot match, and is retained for one day.

### D4 — The merge is the only coverage verdict for a declared App

`bun run validate:full -- --ci-coverage-merge <workspace> --raw <dir> --receipt <path>` refuses an undeclared workspace and any receipt file name other than the canonical `root-coverage-<workspace__>.json`.
It then validates the RAW set before Vitest runs:

- the RAW directories are exactly parts 1 to `N` of that App, for its declared `N`, and nothing else;
- each directory holds exactly its blob and its manifest;
- each manifest names this workspace, its index and the declared count, the installed Vitest version, `complete: true` and exit code 0;
- each manifest's identity equals the merge job's own: repository, checkout SHA, run, attempt, recipe hash and runner hash;
- each blob matches its recorded SHA-256 digest.

The merge then runs native `vitest run --merge-reports` with coverage in the App directory, under the App's unchanged configuration.
The configured floors therefore apply once, to the merged full coverage map.
The replayed test files must equal the native `vitest list --filesOnly` listing, without duplicates, and every listed test and coverage path must lie inside the App.
The merge reads the App's summary at `coverage/<App directory name>/coverage-summary.json`, which `makeCoverage` in `packages/config/vitest-coverage.mts` writes when given that name, as every Kit App does; without it the merge fails closed with an explicit missing-summary error.
Only after all of these checks does the merge write the existing per-workspace receipt, with `partition: { count, blobs }` recording the blob digests.
The merge job uploads that receipt as `root-coverage-<run>-<attempt>-merge-<workspace__>` and its merged report as `coverage-<run>-<attempt>-merge-<workspace__>`, one name per App.
Part manifests and partial reports never authorize.

### D5 — Floors

Parts defer exactly the four global keys: `lines`, `functions`, `branches` and `statements`.
Every part's coverage denominator still includes every `include` file, so a part's percentage can only fall below the merged one: a deferred floor removes false failures, never adds a false pass.
A declared App must express its floors through those four global keys, as `makeCoverage` in `packages/config/vitest-coverage.mts` does; `perFile: true` reuses those keys and is deferred with them.
The runner does not reject Apps with glob-pattern or object-form `perFile` thresholds, but it does not defer those thresholds: they can fail on a part even when the merged run would pass, never the reverse. Partitioning such an App still requires amending this decision.

### D6 — Join

`--ci-join` in `scripts/kit/root-gate.ts` recomputes the declarations and both selected lists from trusted context, including when no App is declared or selected for partitioning.
It requires the producer results in D8, Core, applicable tooling evidence and exactly one complete current-run coverage receipt per selected workspace.
A selected partitioned App's receipt must carry its declared count and that many blob digests; an unpartitioned workspace's receipt must carry no `partition`.
A mode or count mismatch fails closed.
The legacy monolithic `root-coverage.json` receipt is always refused: hosted inventories require per-workspace evidence regardless of declarations.
The `ci` check name, merge-on-green and deploy-gate inputs are unchanged.

### D7 — Workflow topology

In `.github/workflows/ci.yml`, the plan job also emits `parts` (D2).
The `coverage-partitions` job runs a matrix over those descriptors and calls the reusable `.github/workflows/coverage-app.yml` once per selected partitioned App with its `workspace`, `count` and `indices`.
Each call runs its parts as a matrix over `indices`, then its merge, which needs only that call's parts.
A slow or failing App therefore delays or fails only its own merge; no other App's merge needs its parts.
Parts and merges live neither in the existing `coverage` matrix nor in the final `ci` job: `needs` waits for every leg of a matrix, so either placement would put the slowest unrelated leg on each declared App's path.
The callee is a Kit workflow listed in `protected_files`, as [ADR-0009](./0009-kit-namespace-polarity-inheritance-marker.md) D3 requires.

The separate Kit partition-proof workflow calls the same reusable
workflow with the fixed lightweight Kit App `apps/mcp-example` in two parts on pushes to
`main`, dispatch and PRs targeting the reusable workflow or partition runner. Its explicit
trailing `--proof` part and merge mode accepts only that App and count and binds a distinct
runner hash. Proof receipts cannot pass the normal Root join; unsupported or tampered proof
results cannot authorize. This satellite exercises the path, not admission, a Product proof
or a replacement for D4 and the adoption proofs. The workflow is a `kit_only` file: the Kit keeps the proof, and a Product does not carry the file.

### D8 — Producer result

On a non-draft pull request, each coverage producer is skipped before matrix expansion only when its own selected list is empty. Outside the light Product pushes in ADR-0024 D5, the join accepts a skipped partition producer only when its recomputed selected partition list is empty, on PRs, Kit pushes and dispatch alike; otherwise it requires success.
The ordinary coverage producer retains its PR-only empty-selection skip rule. Failed, cancelled, missing or otherwise unsuccessful required producers fail closed, and no sentinel or no-op job stands in for a skipped producer.

### D9 — Runner identity

The runner hash covers `root-gate.ts` and every non-test `root-gate-*.ts` module.
Parts, merges and the join therefore bind the same runner code.

### D10 — Ownership and retirement

The `ci.yml` and `coverage-app.yml` workflows, the runner and the coverage script stay Kit-owned and inherited under [ADR-0009](./0009-kit-namespace-polarity-inheritance-marker.md) D3. The Kit partition-proof workflow stays Kit-owned and is absent from Products (`kit_only`).
A Product declares only in its `config/product/` namespace ([ADR-0009](./0009-kit-namespace-polarity-inheritance-marker.md)) and edits no App configuration or Kit zone; a declared App must already meet the D4 summary precondition.
The App stays the coverage unit ([ADR-0001](./0001-primary-axis-packages-compose-apps.md)); Packages cannot be declared.

Deleting a Product declaration returns that App to ordinary shared coverage packing; remove it when the App no longer needs the capacity.
Remove that App's entry in its owner's weights file in the same change.
Partition declarations are optional, including when a Product omits `example-api` under ADR-0027. Any declaration that remains is still fully validated and proved.

## Adoption proof

Each repository proves the budget before its own admission.
The Kit qualifies and admits its Root change first.
A Product then inherits the merged Kit through its normal upgrade and qualifies its own real CI before its own admission.
No Product proof depends on an unmerged Kit, a Kit-only proof never stands in for a Product, and no Product dual-edits Kit zones.

A declaration is adopted only with both proofs:

- **Native equality:** for each declared App, merged CI coverage equals the local monolithic run of the same tree.
  The parts are disjoint and their union equals the native file listing, the test count is equal, and `coverage-summary.json` is equal per file and in totals, for covered and total counts of all four metrics.
  Any difference blocks adoption.
- **Hosted run:** a complete green run in the repository that holds the declaration exercises the path, with the whole DAG at or under 300 seconds from actual run and job timestamps, and records the RAW artifact sizes.

Fixture evidence in `scripts/kit/test-coverage-order.ts`, `scripts/kit/root-gate.test.ts` and `scripts/kit/ci-preflight.test.ts` is listed under **CP-COVERAGE-PARTITION** in the [critical path inventory](../../testing/critical-path.md); it replaces neither proof.

## Consequences

- **Budget:** parts and merges count toward the 300-second DAG with their own queue, setup, installation, RAW transfer, merge, report, receipt and cleanup.
  Duration weighting can reduce imbalance without adding jobs, but stale or inaccurate weights,
  per-part setup, worker scheduling and VM or queue variance can still dominate.
  No result is guaranteed under VM or queue variance.
- **Concurrency:** for a Ready Product PR, count 3 fixed Root jobs (plan, Core, join), one
  job per ordinary coverage group, `N + 1` per selected declaration, and 0 or 4 Tooling
  jobs. Add the separate Product CI, Secret scan and PR Title jobs (one each with the
  standard Product workflow). With the entire bar in three ordinary groups and two
  partitioned Apps, one at `N` parts and the other at three, an ordinary PR without
  Tooling counts `3 + 3 + (N + 1) + (3 + 1) + 0 + 3` **total jobs**: 19, 20, 21 and 22
  at five, six, seven and eight parts.
  Not all of them are runnable at once: the plan runs first, each merge waits for its
  own parts and the join waits for every producer. After the plan, at most Core, the
  ordinary groups, every part and the three separate jobs are runnable together, the
  **peak runnable jobs** `1 + 3 + N + 3 + 3`: 15, 16, 17 and 18 at five to eight parts.
  That fits the [GitHub Free limit](https://docs.github.com/en/actions/reference/limits#job-concurrency-limits-for-github-hosted-runners)
  of 20 concurrent standard jobs; the limit is shared across the organization and varies
  by plan. Selecting all four Tooling jobs, as on a Kit inheritance PR, adds four to
  both: at eight parts 26 total and 22 peak runnable jobs, so up to two runnable jobs
  can queue. The Product planner reports its Root total without rejecting the PR;
  runnable jobs above available capacity queue. Queue time counts toward the 300-second
  budget. Recount for a different Coverage bar or additional Product workflows.
- **Seven and eight parts:** each part above six adds one job to the total and to the
  peak runnable jobs; the App keeps one merge. Each added part repeats checkout, setup,
  frozen install and RAW upload around a smaller shard, so it adds capacity against the
  part timeout, not a guaranteed shorter DAG, and fixed per-job costs stay
  a separate concern (go-silex/unkillable-kit#223). A Product adopts such a count only
  with its own native equality and hosted run proofs below; the Kit changes no Product
  declaration.
- **Minutes:** [GitHub bills](https://docs.github.com/en/billing/concepts/product-billing/github-actions) no compute for standard GitHub-hosted runners in public repositories, so in the public Kit the extra jobs cost queue time and concurrency, not billed minutes.
  In a private repository each extra job draws its runtime, rounded up per job to a whole minute, from the plan's included Actions usage.
  A private Product pays for the parts and merges of any declared Kit workspaces it selects on full coverage events, as well as for its own declarations. Light Product pushes do not execute coverage partitions.
- **Storage:** RAW blobs carry coverage maps and test results, and their size grows with the suite.
  One-day retention bounds their lifetime; in private repositories they still accrue against the artifact storage allowance shared with Packages (500 MB on GitHub Free), and an exhausted allowance can block uploads and so fail CI.
- **Second topology:** merged and monolithic coverage are different computations of one bar.
  A Vitest or coverage upgrade must keep the equality proof; the version check refuses blobs from a different Vitest version.
- **Reruns:** identity binds the run attempt, so recovering a failed part requires a full-attempt rerun, as for other receipts.
- **Reporters:** parts and merges use Kit-fixed test reporters, so App-configured reporter side effects do not run in CI for a declared App.

## Alternatives rejected

- Paid or larger runners, `isolate: false`, lowered floors or removed tests.
- Cancelling jobs at the 300-second target, which turned slow hosted runners into red `ci` runs with every check passed (go-silex/unkillable-kit#958).
- Product-declared file lists or globs per part, which could exclude tests arbitrarily.
- Arbitrary Product-declared membership, which could exclude tests. Duration weights affect only
  placement of the native discovered files; D4 still refuses an incomplete or duplicated union.
- Parts inside the existing `coverage` matrix, or the merge inside the `ci` join: both wait for the slowest unrelated leg.
- Sentinel jobs, or skipping a nonempty producer: neither proves coverage. Empty partition selections may skip only with trusted recomputation at the join; ordinary coverage keeps its PR-only empty-skip rule.
- One parts matrix and one merge matrix shared by all Apps: every merge would wait for every App's parts.
- Static per-App jobs in `ci.yml`: a Product would have to edit a Kit workflow.
- A merge that polls for its parts, or a last part that merges: a second scheduler beside `needs`.
- A temporary Kit declaration solely for self-proof: the separate isolated satellite keeps the path exercised without making a declaration mandatory.
- Extending the `coverage-order.txt` grammar, which would mix run order with CI topology.
