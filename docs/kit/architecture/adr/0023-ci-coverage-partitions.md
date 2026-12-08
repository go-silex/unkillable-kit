---
title: 'ADR-0023 — CI coverage partitions for heavy Apps'
status: accepted
normative: true
date: 2026-11-14
amended: 2026-12-08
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
summary: 'CI coverage partitions for heavy Apps; full floors apply at merge'
---

# ADR-0023 — CI coverage partitions for heavy Apps

These rules grant no merge, deployment or Product adoption admission; each keeps its own review, proof and authorization.
On 2026-12-08 D3 was amended to use measured file durations for part assignment
(go-silex/unkillable-kit#542); the partition limit and adoption proof remain unchanged.

## Context

The `ci` check must prove the whole quality DAG within 300 seconds, including every producer's queue, setup, installation, artifact and report handling, receipts, join and cleanup ([ops model](../../testing/ops-model.md#ci-runtime-budget)).
Before partitioning, the Coverage plan gave each App one dedicated job, so one App's single Vitest run could bound the whole DAG.
A longer timeout, paid or larger runners, removed tests, lowered floors and weakened per-file isolation are excluded.
Hosted runs vary with the VM and the queue, and the cause of slow legs is not identified: this decision adds capacity and is not a causal fix.

## Decision

### D1 — Partition declarations

A partition declaration `apps/<name> <N>` asks CI to run that App's coverage as `N` parts, with `N` from 2 to 4.
Kit declarations live in the `COVERAGE_PARTITIONS` array of `scripts/kit/test-coverage.ts`.
Product declarations live in the Product-owned `config/product/coverage-partitions.txt`: one declaration per line, `#` comments allowed.
The coverage runner validates them whenever it resolves the discovered Coverage bar, including in local `validate:full`.
A malformed line, a workspace outside `apps/*`, a count outside 2 to 4, a duplicate (also across Kit and Product), a workspace outside the discovered Coverage bar or a Product line that names a Kit App fails.

A Product declaration names a Product App only, as [ADR-0024](./0024-root-single-quality-gate.md) D2 defines it: a pull request that [ADR-0024](./0024-root-single-quality-gate.md) D4 narrows omits Kit-owned workspaces from coverage, so a Product file must not change a Kit workspace's tier or partitions.
A line of `config/product/coverage-partitions.txt` that meets every other condition above is refused when it names a Kit App.
The Product tier file `config/product/coverage-order.txt` follows the same rule: a line with two fields and a known tier is refused when it names anything other than a Product App, before the duplicate and membership checks.
The coverage runner loads the Kit App roster before reading either Product declaration file, even when both files are absent, and stops if the roster cannot be loaded; only the standalone Kit order listing bypasses this load.
The Kit tiers and partition declarations in `scripts/kit/test-coverage.ts` take no ownership check.

Every tree that carries `example-api` declares `apps/example-api 2` (D10), and every run of it validates that declaration; every local run and push exercises it. Pull requests exercise it only when Kit-owned workspaces are selected ([ADR-0024](./0024-root-single-quality-gate.md)).
This declaration is the Kit self-proof, not a capacity claim about that App.

### D2 — Two execution topologies, one bar

Local Root stays canonical.
`validate:full` runs every workspace, declared or not, as one monolithic coverage run under its complete configured floors. The coverage runner invokes `bunx vitest run --coverage` for non-Product workspaces and uses `scripts/kit/root-gate-coverage-floors.ts` under Node for Product Apps. The Root recipe body and step order are unchanged.
When a run includes `test:coverage`, Root validates the declarations before its first task and relays the coverage script's diagnostics if they are invalid. The coverage runner also validates them at execution.
Declarations never change local execution.

CI is the second topology for the same bar.
`--coverage-plan` gives each selected unpartitioned Product App a dedicated job and packs the other selected unpartitioned workspaces into shared jobs. `--coverage-parts-plan` emits one descriptor per selected partitioned App: `id` equal to `apps__<name>`, `workspace`, `count` and `indices`, the part indices 1 to `count`.
The plans validate the full bar before selection and together cover the selected bar exactly once. A pull request that [ADR-0024](./0024-root-single-quality-gate.md) D4 narrows selects only Product workspaces; pushes always select the full bar.
When the topologies disagree, the local monolithic run is the reference.

### D3 — Parts produce RAW evidence, never a receipt

`scripts/kit/root-gate.ts` dispatches the part and merge modes, and `scripts/kit/root-gate-parts.ts` implements them.
`bun run validate:full -- --ci-coverage-part <workspace> <index>/<count> --raw <dir>` requires the declared count.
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

`--ci-join` in `scripts/kit/root-gate.ts` recomputes the declarations and both selected lists from trusted context and refuses declarations without the Kit `apps/example-api 2` one (D10) in a tree that carries `example-api`.
It requires the producer results in D8, Core, applicable tooling evidence and exactly one complete current-run coverage receipt per selected workspace.
A selected partitioned App's receipt must carry its declared count and that many blob digests; an unpartitioned workspace's receipt must carry no `partition`.
A mode or count mismatch fails closed.
The legacy monolithic `root-coverage.json` receipt is always refused, since a partition is always declared.
The `ci` check name, merge-on-green and deploy-gate inputs are unchanged.

### D7 — Workflow topology

In `.github/workflows/ci.yml`, the plan job also emits `parts` (D2).
The `coverage-partitions` job runs a matrix over those descriptors and calls the reusable `.github/workflows/coverage-app.yml` once per selected partitioned App with its `workspace`, `count` and `indices`.
Each call runs its parts as a matrix over `indices`, then its merge, which needs only that call's parts.
A slow or failing App therefore delays or fails only its own merge; no other App's merge needs its parts.
Parts and merges live neither in the existing `coverage` matrix nor in the final `ci` job: `needs` waits for every leg of a matrix, so either placement would put the slowest unrelated leg on each declared App's path.
The callee is a Kit workflow listed in `protected_files`, as [ADR-0009](./0009-kit-namespace-polarity-inheritance-marker.md) D3 requires.

### D8 — Producer result

On a non-draft pull request, each coverage producer is skipped before matrix expansion only when its own selected list is empty. The join accepts `skipped` only for an empty recomputed list on a pull request, and otherwise requires the producer to succeed.
The partition plan is never empty on push: the Kit declaration remains mandatory where `example-api` is carried, and a Product that omits it declares at least one partition of its own. Producer job conditions must be provably true on push to the [deploy-gate loader](../../deploy-cloudflare.md), for example through a `github.event_name != 'pull_request'` disjunct.
Missing or unsuccessful required evidence never passes, and no sentinel or no-op job stands in for a skipped producer.

### D9 — Runner identity

The runner hash covers `root-gate.ts` and every non-test `root-gate-*.ts` module.
Parts, merges and the join therefore bind the same runner code.

### D10 — Ownership and retirement

The `ci.yml` and `coverage-app.yml` workflows, the runner and the coverage script stay Kit-owned under [ADR-0009](./0009-kit-namespace-polarity-inheritance-marker.md) D3.
A Product declares only in its `config/product/` namespace ([ADR-0009](./0009-kit-namespace-polarity-inheritance-marker.md)) and edits no App configuration or Kit zone; a declared App must already meet the D4 summary precondition.
The App stays the coverage unit ([ADR-0001](./0001-primary-axis-packages-compose-apps.md)); Packages cannot be declared.

Deleting a Product declaration returns that App to one dedicated coverage job; remove it when the App no longer needs the capacity, unless it is the last Product declaration and `example-api` is omitted.
Remove that App's entry in its owner's weights file in the same change.
Every tree that carries `example-api` requires the Kit declaration `apps/example-api 2`, even on pull requests that do not select Kit-owned workspaces: the parts plan and the join refuse declarations without it.
A Product that omits `example-api` under ADR-0027 declares at least one partition of its own instead; removing the declaration any other way requires amending this decision.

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
- **Concurrency:** each declared App replaces one coverage job with `N` parts and one merge.
  All jobs count against the account's concurrent-job limit (20 standard jobs on GitHub Free), and queued time counts against the same 300 seconds.
- **Minutes:** [GitHub bills](https://docs.github.com/en/billing/concepts/product-billing/github-actions) no compute for standard GitHub-hosted runners in public repositories, so in the public Kit the extra jobs cost queue time and concurrency, not billed minutes.
  In a private repository each extra job draws its runtime, rounded up per job to a whole minute, from the plan's included Actions usage.
  Products inherit the Kit declaration. A private Product pays for the `example-api` parts and merge on pushes and pull requests that select Kit-owned workspaces, as well as for its own declarations.
- **Storage:** RAW blobs carry coverage maps and test results, and their size grows with the suite.
  One-day retention bounds their lifetime; in private repositories they still accrue against the artifact storage allowance shared with Packages (500 MB on GitHub Free), and an exhausted allowance can block uploads and so fail CI.
- **Second topology:** merged and monolithic coverage are different computations of one bar.
  A Vitest or coverage upgrade must keep the equality proof; the version check refuses blobs from a different Vitest version.
- **Reruns:** identity binds the run attempt, so recovering a failed part requires a full-attempt rerun, as for other receipts.
- **Reporters:** parts and merges use Kit-fixed test reporters, so App-configured reporter side effects do not run in CI for a declared App.

## Alternatives rejected

- A longer timeout, paid or larger runners, `isolate: false`, lowered floors or removed tests.
- Product-declared file lists or globs per part, which could exclude tests arbitrarily.
- Arbitrary Product-declared membership, which could exclude tests. Duration weights affect only
  placement of the native discovered files; D4 still refuses an incomplete or duplicated union.
- Parts inside the existing `coverage` matrix, or the merge inside the `ci` join: both wait for the slowest unrelated leg.
- Sentinel jobs, or skipping a nonempty producer: neither proves coverage. [ADR-0024](./0024-root-single-quality-gate.md) D5 admits an empty-plan skip on pull requests only, with a trusted recomputation at the join and push rules unchanged.
- One parts matrix and one merge matrix shared by all Apps: every merge would wait for every App's parts.
- Static per-App jobs in `ci.yml`: a Product would have to edit a Kit workflow.
- A merge that polls for its parts, or a last part that merges: a second scheduler beside `needs`.
- A temporary Kit declaration for the proof only, which would leave the path unexercised afterwards.
- Extending the `coverage-order.txt` grammar, which would mix run order with CI topology.
