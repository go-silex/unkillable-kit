---
title: 'ADR-0034 — Public Kit contract vs internal delivery tooling'
status: accepted
normative: true
date: 2026-12-20
amended: 2026-12-21
axial: false
related:
  - docs/kit/architecture/adr/0001-primary-axis-packages-compose-apps.md
  - docs/kit/architecture/adr/0009-kit-namespace-polarity-inheritance-marker.md
  - docs/kit/architecture/adr/0023-ci-coverage-partitions.md
  - docs/kit/architecture/adr/0024-root-single-quality-gate.md
  - docs/kit/architecture/adr/0027-product-omits-kit-apps.md
  - docs/kit/product-consumer-contract.md
  - docs/kit/testing/ops-model.md
  - docs/kit/ci-app-setup.md
  - 'go-silex/unkillable-kit#710'
  - 'go-silex/unkillable-kit#881'
  - 'go-silex/unkillable-kit#882'
  - 'go-silex/unkillable-kit#883'
  - 'go-silex/unkillable-kit#884'
  - 'go-silex/unkillable-kit#885'
  - 'go-silex/unkillable-kit#897'
  - 'go-silex/unkillable-kit#912'
  - 'go-silex/unkillable-kit#913'
summary: 'Separate the public Kit quality contract from internal delivery tooling and define a contributor fast path'
---

# ADR-0034 — Public Kit contract vs internal delivery tooling

> **Status: accepted (normative).** Accepted on `2026-12-20` under `go-silex/unkillable-kit#710`,
> with all five tracked migration follow-ups opened (`go-silex/unkillable-kit#881` through
> `go-silex/unkillable-kit#885`). **No code, workflow, hook or ownership zone moves in this
> change.** Existing accepted ADRs (`ADR-0009`, `ADR-0024`, `ADR-0025`, `ADR-0027`) remain
> binding until each tracked migration step passes its four-axis proof. **D1 amended on
> `2026-12-21`** (`go-silex/unkillable-kit#881`): server rulesets around the merge gate, which
> stays the only lander; the amendment authorizes no live operation.

## Context

The Kit's primary mission is shared `@kit/*` packages composed by independent Product apps
(`ADR-0001`). Over time, Kit-owned paths (`config/kit/zero-edit-zones.json`) have absorbed both
the **public Kit quality contract** (checks that protect Product apps from runtime, security,
schema and supply-chain regressions) and **internal maintainer delivery machinery** built
originally to work around GitHub Free limits on private repositories (custom merge-queue
workflows, exact-head comment authorization, Dependabot orchestration, 58 tooling self-tests,
synthetic multi-shard outer proofs, and full-bar local pre-push runs on Kit and unnarrowed
Product pushes).

This coupling carries three compounding costs:

1. **Code and maintenance surface:** at commit `31d8e241`, `scripts/kit/` contains **336
   executable code files (`.ts`/`.sh`/`.cjs`, `103,700` LOC, including `79` `test-*` / `*.test.ts`
   files / `54,623` test LOC)** and `.github/workflows/` contains **17 workflows (`2,324` LOC)**
   — comparable in size to all `@kit/*` runtime packages combined.
2. **Contributor feedback loop:** excluding deletion-only pushes (`pre-push-validate.ts`) and
   Product pushes eligible for narrowed local coverage (`ADR-0024` D7), local pushes run
   `validate:full` (35 tasks, including full 30-workspace coverage) plus `validate:tooling` (58
   self-tests) when tooling inputs change, costing **3–4 minutes wall-clock** before the commit
   leaves the workstation.
3. **Consumer inheritance drag:** Product consumers inherit maintainer workflows, Kit-only E2E
   and retired stubs, and Kit-internal script self-tests that do not test Product application code,
   forcing every CI change to preserve dual Kit/Product compatibility across custom routing, shard
   tables and synthetic proof matrices.

## Measured baseline (`31d8e241`, `2026-12-19`)

All measurements below come strictly from the public `go-silex/unkillable-kit` repository. Current
post-merge figures at `31d8e241` (after `go-silex/unkillable-kit#873`,
`go-silex/unkillable-kit#874` and `go-silex/unkillable-kit#879`) are separated from pre-merge
historical reference samples.

### Repository surface (`31d8e241`)

| Surface                                        |        Count |     LOC | Notes                                                                                                   |
| ---------------------------------------------- | -----------: | ------: | ------------------------------------------------------------------------------------------------------- |
| `scripts/kit/` (`.ts`/`.sh`/`.cjs` code files) |    336 files | 103,700 | 257 runtime/helper (`49,077` LOC, incl. 3-L `.cjs` launcher) + 79 `test-*` / `*.test.ts` (`54,623` LOC) |
| `.github/workflows/*.yml`                      | 17 workflows |   2,324 | Includes `ci.yml` (`475` L), `merge-on-green.yml` (`270` L)                                             |
| `validate:full` (`package.json`)               |     35 tasks |       — | Root Core (eligible readers batched 2-at-a-time on complete checkouts, rest serial) + 30-workspace cov  |
| `validate:tooling` (`package.json`)            |     58 tasks |       — | 21 `product-compat` probes + 37 remaining self-tests (Product PRs run 0 if skipped, else 21 or 58)      |

### Local pre-push wall-clock (Kit checkout, Lefthook pre-push)

Measured on full Kit pushes with `validate:full` and `validate:tooling` running in parallel
(`scripts/kit/pre-push-validate.ts`):

| Sample (Kit commit)                                     | Cohort                                         | Allocated CPUs             | Pre-push wall | Top `validate:full` tasks                                                               | `validate:tooling` CPU sum |
| ------------------------------------------------------- | ---------------------------------------------- | -------------------------- | ------------: | --------------------------------------------------------------------------------------- | -------------------------: |
| `8cf5502f` (`go-silex/unkillable-kit#879` head)         | Current                                        | 10 (`full 6`, `tooling 4`) |   **239.4 s** | `test:coverage` `152.2 s`, `typecheck:reference` `22.9 s`, `better-auth:check` `10.5 s` |       `910.7 s` (58 tasks) |
| `7e0e0f3f` (earlier `go-silex/unkillable-kit#873` head) | Historical (pre-`go-silex/unkillable-kit#879`) | 12 (`full 8`, `tooling 4`) |   **195.2 s** | `test:coverage` `150.3 s`, `typecheck:reference` `15.2 s`, `better-auth:check` `9.4 s`  |       `580.7 s` (58 tasks) |

In both runs, `deny-upstream.sh` (`~10 ms`) and two-pass `trufflehog.sh` (`~2.2–2.5 s`) are
negligible; **>75 % of local pre-push wall-clock** is full-monorepo `test:coverage` across all 30
workspaces plus the full Root Core check suite (which batches eligible read-only tasks two at a
time on complete checkouts before running remaining serial tasks; `scripts/kit/root-gate-tasks.ts`).

### GitHub Actions CI per PR and push (`go-silex/unkillable-kit`, `ci.yml`)

Current baseline runs (at and immediately preceding `31d8e241`) alongside the historical 30-run
cohort (`2026-12-17..2026-12-18`, prior to `go-silex/unkillable-kit#873`,
`go-silex/unkillable-kit#874` and `go-silex/unkillable-kit#879`):

| Run category                                   | Cohort                                  |  Sample | Executed jobs |    Wall (median or run) |          Cumulative runner time |
| ---------------------------------------------- | --------------------------------------- | ------: | ------------: | ----------------------: | ------------------------------: |
| Push to `main` (`31d8e241`, run `50536407662`) | Current (post-merge)                    |   1 run |            15 |               **212 s** | **23.2 min** (`32` rounded min) |
| Ready Kit PR (`8cf5502f`, run `50534520455`)   | Current (`go-silex/unkillable-kit#879`) |   1 run |            15 |               **193 s** | **22.6 min** (`31` rounded min) |
| Ready Kit PR (no Tooling)                      | Historical (`2026-12-17..18`)           | 12 runs |             6 | **187 s** (`157–253 s`) |     **7.3 min** (`6.1–8.0 min`) |
| Ready Kit PR (Tooling + `outer-proof`)         | Historical (`2026-12-17..18`)           |  8 runs |            15 | **216 s** (`199–272 s`) |  **23.1 min** (`21.9–24.0 min`) |
| Push to `main` (Tooling + `outer-proof`)       | Historical (`2026-12-17..18`)           | 10 runs |            15 | **252 s** (`205–444 s`) |  **23.2 min** (`21.8–24.7 min`) |

For private repositories, published GitHub plan limits frame the structural trade-off behind merge
automation: GitHub Free provides no private Rulesets or native Auto-merge, caps standard
concurrency at **20 jobs**, and includes **$12/month** of compute; GitHub Team ($4/user/month)
adds server-enforced Rulesets, native Auto-merge, **60 concurrent standard jobs**, 2 GB artifact
storage, and **$18/month** of included compute.

## Inventory and classification

Every Kit delivery mechanism is classified into one of four buckets:

- **Kit contract:** owned by the Kit (`config/kit/zero-edit-zones.json`) and inherited by Products
  to protect application correctness, security, schema integrity and upgradeability.
- **Optional Product capability:** shipped as opt-in templates or scripts that a Product enables
  explicitly, never forced in Kit-owned zero-edit paths.
- **Maintainer tooling (move out):** internal Kit maintenance, self-testing or release/merge
  operations that should move out of Product-inherited paths (or retire in favor of native
  platform controls).
- **Retired (remove):** inactive no-op workflow stubs kept only for historical links.

### Classification table

| #   | Mechanism                                           | Surface (`31d8e241`)                                                                              | Consumers                                                      | Classification                                                                                |
| --- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| 1   | **Core quality & security gates**                   | `ci.yml`, `coverage-app.yml`, `secret-scan.yml`, core `validate:full`                             | Kit + all Products                                             | **Kit contract**                                                                              |
| 2   | **Pre-push gate & local hooks**                     | 23 files, `5,808` LOC (`lefthook.yml`, `.lefthook/`, `pre-push-validate.ts`)                      | Kit + all Products                                             | **Kit contract — contributor fast path**                                                      |
| 3a  | **Code-hygiene & link gates**                       | Subset of 15 files (`3,885` LOC): `file_length`, `folder_size`, `debt:check`, links               | Kit + all Products                                             | **Kit contract**                                                                              |
| 3b  | **Process documentation gates**                     | Remaining `doc:check` (`doc-hygiene-baseline`, `qualified-refs`, `adr`, `changelog`)              | Primarily Kit process                                          | **Maintainer tooling (move out)**                                                             |
| 4a  | **Product-checkout contract probes**                | 21-task `productCompatToolingTasks` (`scripts/kit/root-gate-product-probes.ts`)                   | Products (live checkout) + Kit                                 | **Kit contract** _(preserve live Product-checkout execution; relocate out of Tooling shards)_ |
| 4b  | **Kit-internal Tooling self-tests & `outer-proof`** | 17 orchestrator/proof files (`6,763` LOC) + 37 non-`product-compat` tasks (`ci.yml` dispatch)     | Kit maintainers _(Product PRs: 0 skipped, 21 compat, 58 full)_ | **Maintainer tooling (move out)**                                                             |
| 5   | **Merge gate, Head auth & Dependabot**              | 28 files, `15,327` LOC (`merge-on-green.yml`, `lib/merge-gate*.ts`, `lib/head-authorization*.ts`) | Kit + Free-private Products                                    | **Maintainer tooling (move out / replace)**                                                   |
| 6   | **Release preparation**                             | 4 files, `4,258` LOC (`release-prepare.yml`, `release-prepare.ts`)                                | Kit; optional for Products                                     | **Optional Product capability**                                                               |
| 7   | **Deploy & staging promotion**                      | 21 files, `7,281` LOC (`deploy-gate*`, `deploy-verify*`, `staging-pin*`, alerts)                  | Optional per Product                                           | **Optional Product capability**                                                               |
| 8   | **Kit showcase & browser E2E**                      | 7 files, `1,028` LOC (`e2e.yml`, `e2e-ci.ts`, `smoke-quickstart.ts`, E2E tests)                   | Kit only (inherited no-op in Products)                         | **Maintainer tooling (Kit-only; move out of Product paths)**                                  |
| 9   | **Retired `deploy-main.yml` stub**                  | 1 file, `34` LOC (`.github/workflows/deploy-main.yml`)                                            | None (no-op notice)                                            | **Retired (remove)**                                                                          |

### Per-mechanism inventory (guarantees, tests, consumers)

1. **Core quality & security gates (`Kit contract`):**
   - _Surface:_ `.github/workflows/{ci,coverage-app,secret-scan}.yml`, core `validate:full`
     checks (`lint`, `typecheck`, `test:coverage`, `zero-edit`, `better-auth:check`,
     `migrations-contract:check`, `migration-prefixes:check`, `wrangler-migrations:check`,
     `lock-provenance:check`, `lock-ranges:check`, `release-age-excludes:check`, `import-boundary`,
     `openapi:check`, `env:check`, `build:kit`, `smoke:mcp`, `knip`, `license:check`,
     `actions-pin:check`, `stack-contract:check`, `banlist`, `zod-major`, `zod-locales:check`,
     `test:zod-entry-init`, `ts-major`, `bun-version:check`), shared CI/test-harness helpers
     (`scripts/kit/ci-job-budget.ts` invoked by `.github/workflows/ci.yml:125` and
     `test:ci-preflight`, plus `scripts/kit/lib/self-test.ts` and
     `scripts/kit/lib/self-test-launch-audit.ts` while retained Core, Row 4a or opt-in Row 6/7
     suites import them), plus lifecycle tools (`create-product.ts`, `kit-upgrade.ts`,
     `extract-dry-run.ts`).
   - _Guarantee:_ protects Product apps against runtime regressions, Better Auth / D1 / Worker
     isolation leaks, committed secrets (verified + custom `sk_` detector), zero-edit drift,
     supply-chain lock regressions and coverage floor drops.
   - _Runnable self-tests:_ `test:root-gate`, `test:product-root-gate`,
     `test:root-gate-better-auth:{enrollment,cookies,issuers,inputs,resolution}`,
     `test:migrations-contract`, `test:migration-prefixes`, `test:wrangler-migrations`,
     `test:lock-provenance`, `test:lock-ranges`, `test:release-age-excludes`,
     `test:dogfood-zero-edit`, `test:import-boundary`, `test:kit-upgrade`,
     `test:create-product-preflight`, `test:extract-dry-run`, `test:typecheck-gate`.
   - _Internal simplification:_ consolidate small toolchain checks internally and retire
     `typecheck:reference` once `go-silex/unkillable-kit#245` clears its exit condition.

2. **Pre-push gate & local hooks (`Kit contract — contributor fast path`):**
   - _Surface:_ `lefthook.yml`, `.lefthook/pre-push/{deny-upstream,trufflehog,validate}.sh`,
     `scripts/kit/pre-push-validate.ts`, `scripts/kit/lefthook-pre-commit.ts`,
     `scripts/kit/lefthook-biome-staged.ts`, `scripts/kit/root-gate-local-*.ts`,
     `scripts/kit/trufflehog-check.ts`.
   - _Guarantee:_ runs staged Biome, staged `check_file_length.ts` and staged TruffleHog on
     pre-commit (`lefthook-pre-commit.ts`); blocks accidental pushes to Kit `upstream`, stops
     secrets before push (verified + custom `sk_` pass), skips both lanes on deletion-only pushes
     (`pre-push-validate.ts`), and narrows Product local coverage when eligible (`ADR-0024` D7).
   - _Runnable self-tests:_ `test:deny-upstream`, `test:trufflehog-pin`, `test:lefthook-deletes`,
     `test:worktree-hooks`, `test:root-gate`.

3a. **Code-hygiene & internal Markdown link gates (`Kit contract`):**

- _Surface:_ `scripts/kit/check_file_length.ts` (300-line cap),
  `scripts/kit/check_folder_size.ts` (40-file cap), `scripts/kit/check-debt.ts`, internal link
  checking in `scripts/kit/check-doc-hygiene.ts`, `config/kit/{file,folder}_exemptions.txt`.
- _Guarantee:_ stops AI-generated god-files, enforces structured `DEBT:<slug>` justification on
  lint/TS suppressions, and catches broken internal documentation links (`<0.5 s` total).
- _Runnable self-tests:_ `test:file-length`, `test:folder-size`, `test:debt`, `test:doc-hygiene`.

3b. **Process documentation gates (`Maintainer tooling — move out of Product contract`):**

- _Surface:_ 400-byte line / 60 KB file ratchet (`config/kit/doc-hygiene-baseline.json`),
  `scripts/kit/check-qualified-refs.ts`, `scripts/kit/check-adr-frontmatter.ts`,
  `scripts/kit/release-prepare.ts --check-changelog`.
- _Guarantee:_ Kit-internal documentation byte budgets, cross-repository `#N` qualification,
  Kit ADR index sync, and `release-prepare` CHANGELOG grammar.
- _Runnable self-tests:_ `test:doc-hygiene` (runs `test-doc-hygiene.ts`,
  `test-adr-frontmatter.ts`, `test-qualified-refs.ts` and `test-checkout-inventory.ts`),
  `test:release-prepare`.

4a. **Live Product-checkout contract probes (`Kit contract` — relocate out of Tooling shards):**

- _Surface:_ the 21-task `productCompatToolingTasks` list in
  `scripts/kit/root-gate-product-probes.ts` (established under `ADR-0024` D5 and
  `go-silex/unkillable-kit#874`), including the five Better Auth probes
  (`test:root-gate-better-auth:{enrollment,cookies,issuers,inputs,resolution}`) explicitly
  protected by `ADR-0027` § Supporting rules and `ADR-0025` D4, plus live lock/build/config
  probes (`test:lock-ranges`, `test:lock-provenance`, `test:typecheck-gate`,
  `test:vitest-cache`, `test:knip-config`, `test:cf-builds`, `test:lefthook-deletes`,
  `test:falsify`, `test:biome-strict`, `test:deps-guard`, `test:release-age-excludes`,
  `test:gallery`, `test:stack-contract`, `test:doc-hygiene`, `test:bun-version`,
  `test:ci-preflight`).
- _Guarantee:_ exercises the actual Product checkout's lockfile, installed dependencies, root
  tool configs and Better Auth runtime resolution — guarantees that synthetic Kit fixtures
  alone cannot prove.
- _Current execution vs target ownership:_ under `ADR-0024` D5 and `.github/workflows/ci.yml`,
  hosted Product PRs have three current Tooling outcomes: **0 tasks (0 shards, `ci.yml:113-115`)**
  when `scripts/kit/select-tooling.ts` skips the Tooling lane (e.g., ordinary Product app source
  edits or metadata-only App manifest edits); **21 tasks (`product-compat`, 2 shards)** when
  Tooling is selected on an eligible Product PR; and **58 tasks (`full`, 4 shards)** when Tooling
  is selected on a full-bar Product PR (e.g., touching `bun.lock`, manifests, exemptions or root
  tool configs). Target ownership keeps required live Product-checkout probes in the Kit contract
  (relocated out of Tooling shards). Note that `test:ci-preflight` currently reads
  `.github/workflows/coverage-app-proof.yml` (`scripts/kit/ci-preflight.test.ts:44-53`) and
  imports/references Row 4b Tooling/`outer-proof` modules (`scripts/kit/lib/outer-proof-receipts.ts`,
  `scripts/kit/lib/tooling-shards.ts`, `scripts/kit/root-gate-tooling.ts`, `scripts/kit/outer-proof.ts`,
  `scripts/kit/select-outer-proof.ts`), which Step 4 must decouple before those files leave
  Products. Its `scripts/kit/ci-job-budget.ts` import is shared with `.github/workflows/ci.yml:125`
  and stays retained under Row 1 (unless both `ci.yml` and `test:ci-preflight` decouple it together).

4b. **Kit-internal Tooling self-tests, `outer-proof` & Kit-only `coverage-app-proof.yml` (`Maintainer tooling — move out`):**

- _Surface:_ `.github/workflows/coverage-app-proof.yml` (`43` LOC — Kit-only `apps/mcp-example`
  partition proof, not a Product Tooling shard producer; ordinary and synthetic Tooling shards
  dispatch in `.github/workflows/ci.yml`), `scripts/kit/select-tooling.ts`,
  `scripts/kit/select-tooling.test.ts`, `scripts/kit/root-gate-tooling.ts`,
  `scripts/kit/root-gate-tooling-scope.ts`, `scripts/kit/root-gate-tooling-scope.test.ts`,
  `scripts/kit/outer-proof.ts`, `scripts/kit/select-outer-proof.ts`,
  `scripts/kit/lib/tooling-shards.ts`, `scripts/kit/lib/outer-proof-checkout.ts`,
  `scripts/kit/lib/outer-proof-finalize.ts`, `scripts/kit/lib/outer-proof-receipts.ts`,
  `scripts/kit/check-bar-ssot.ts`, `scripts/kit/test-check-bar-ssot.ts`,
  `scripts/kit/lib/bar-ssot-push-fixture.ts`, `scripts/kit/ci-join-no-node.test.ts`,
  `scripts/kit/test-self-test-runner.ts` (`17` files, `6,763` LOC), and the 37 non-`product-compat`
  `validate:tooling` tasks. Shared helpers `scripts/kit/ci-job-budget.ts` (Row 1 Core CI) and
  `scripts/kit/lib/{self-test,self-test-launch-audit}.ts` (imported by retained Core
  `test:zod-entry-init`, Row 4a probes including `test:vitest-cache`, and opt-in Row 6/7 suites)
  remain available in Product paths until every retained caller is migrated or decoupled first.
- _Guarantee:_ verifies Kit script invariants, CI workflow contracts, shard packing, Kit
  `apps/mcp-example` partition proof, and synthetic Product parity. Under current `ADR-0024` D5,
  hosted Product PRs run 0 tasks when `select-tooling.ts` skips the lane, 21 when selected in
  `product-compat`, and all 58 when selected in `full`. Target ownership removes
  `coverage-app-proof.yml` and Tooling shard orchestration from the mandatory Product
  `validate:tooling` lane and gives the 37 non-`product-compat` tasks a disjoint disposition:
  **30 Kit-only suites** (29 Kit-internal / Kit-contract self-tests plus Row 8 `test:e2e-ci-runner`) move
  exclusively to Kit CI (Step 4), **2 Row 5 suites** (`test:merge-gate`,
  `test:dependabot-alert-slack`) keep running on Product PRs wherever they run today while Row 5
  removal is on hold (D1 as amended `2026-12-21`), and **5 Row 6/7 suites** (`test:release-prepare`, `test:promote-deploy`,
  `test:pin-staging`, `test:deploy-verify`, `test:production-alerts`) stay available as opt-in
  capability self-tests for opted-in Products under Step 5 (while remaining tested in Kit CI).
- _Runnable self-tests:_ `test:tooling-selector`, `test:ci-join-no-node`, `test:bar-ssot`,
  `test:self-test-runner`, `test:root-gate-ci-context`, and the remaining 32 non-`product-compat`
  `validate:tooling` suites partitioned above (`test:ci-preflight` stays in `4a`).

5. **Merge gate, Head authorization & Dependabot automation (`Maintainer tooling — move out`):**
   - _Surface:_ `.github/workflows/{merge-on-green,dependabot-automerge,dependabot-alert-slack}.yml`,
     `.github/workflows/{pr-title,close-linked-issues}.yml`, `scripts/kit/merge-gate-cli.ts`,
     `scripts/kit/lib/merge-gate*.ts`, `scripts/kit/lib/head-authorization*.ts`,
     `scripts/kit/dependabot-*.ts`, `scripts/kit/lib/dependabot-run.ts`, `docs/kit/ci-app-setup.md`.
   - _Guarantee:_ emulates branch protection and auto-merge on GitHub Free private repositories,
     verifies exact-SHA `kit-head-authorization:v1` receipts (including timeline invalidation on
     reopen/force-push/head-restore and Dependabot base-SHA advance), and automates Dependabot
     merges/alerts.
   - _Runnable self-tests:_ `test:merge-gate` (`6,357` LOC), `test:dependabot-alert-slack`,
     `test:dogfood-zero-edit` (runs `test-dogfood-zero-edit.ts` and `test-product-dependabot.ts`).
   - _Disposition (D1 as amended `2026-12-21`):_ the row stays in place; the merge gate remains
     the only lander, and moving this row out is on hold in `go-silex/unkillable-kit#881`. The
     classification above records the `31d8e241` inventory.

6. **Release preparation (`Optional Product capability`):**
   - _Surface:_ `.github/workflows/release-prepare.yml`, `scripts/kit/release-prepare.ts`,
     `scripts/kit/lib/release-prepare-*.ts`.
   - _Guarantee:_ automates versioned CHANGELOG release pull requests and release tag validation.
   - _Runnable self-tests:_ `test:release-prepare` (removed from mandatory Product `validate:tooling`
     under Step 4; preserved as an opt-in capability self-test under Step 5).

7. **Deploy & staging promotion (`Optional Product capability`):**
   - _Surface:_ `.github/workflows/{deploy-gate,deploy-verify,deploy-verify-branch}.yml`,
     `.github/workflows/{staging-pin,production-alerts}.yml`, `scripts/kit/promote-deploy.ts`,
     `scripts/kit/pin-staging.ts`, `scripts/kit/push-staging.ts`, `scripts/kit/deploy-verify.ts`,
     `scripts/kit/read-deploy-verify-config.sh`, `scripts/kit/production-alerts.ts`,
     `scripts/kit/production-alerts-config.ts`, `scripts/kit/check-deploy-cf-config.ts`,
     `scripts/kit/lib/deploy-verify.ts`, `scripts/kit/lib/deploy-verify-*.ts`,
     `scripts/kit/lib/deploy-gate-*.ts`, `scripts/kit/lib/deploy-ref-probe.ts`,
     `scripts/kit/lib/satellite-workflow-test.ts`, and shared `scripts/kit/lib/latest-run.ts`
     (imported by `promote-deploy.ts` and retained for opted-in promotion if Row 5 later retires
     `merge-gate.ts`). Note that `test:ci-preflight` currently reads
     `.github/workflows/staging-pin.yml` unconditionally (`scripts/kit/ci-preflight.test.ts:106`),
     which Step 5 must decouple before Products omit `staging-pin.yml`.
   - _Guarantee:_ enforces exact-SHA promotion to deploy branches, verifies deployed Worker SHAs,
     pins staging commits, and monitors production alert heartbeats.
   - _Runnable self-tests:_ `test:promote-deploy`, `test:pin-staging`, `test:deploy-verify`,
     `test:production-alerts` (removed from mandatory Product `validate:tooling` under Step 4;
     preserved as opt-in capability self-tests under Step 5).

8. **Kit showcase & browser E2E (`Maintainer tooling — Kit-only`):**
   - _Surface:_ `.github/workflows/e2e.yml`, `scripts/kit/e2e-ci.ts`,
     `scripts/kit/smoke-quickstart.ts`, `scripts/kit/lib/{quickstart-contract,test-e2e-workflow}.ts`,
     `scripts/kit/test-e2e-ci.ts`, `scripts/kit/test-quickstart.ts`, and the `package.json` entry
     points `smoke:quickstart`, `test:e2e:ci`, `test:e2e-ci-runner`, and `test:e2e:design-system`
     (which dispatches directly to `@kit/example-web`, `package.json:23`).
   - _Guarantee:_ verifies the Kit README quickstart and showcase Chromium flows on `main` or dispatch
     (`go-silex/unkillable-kit#641`). Both substantive jobs require `mode == 'kit'`, so the
     inherited workflow and entry points perform no Product verification and should not stay in
     Product paths.
   - _Runnable self-tests:_ `test:e2e-ci-runner`.

9. **Retired `deploy-main.yml` stub (`Retired — remove`):**
   - _Surface:_ `.github/workflows/deploy-main.yml` (`34` LOC).
   - _Guarantee:_ none — retired no-op kept only for old `workflow_run` links; not an active
     Product template and scheduled for removal once legacy links are cleared.

## Decisions

### D1 — Server rulesets around the merge gate, which stays the only lander

Custom merge-queue emulation (`15,327` LOC) exists primarily because GitHub Free private
repositories lack Rulesets and native Auto-merge. Even with that machinery, a repository writer can
bypass `merge-on-green` on GitHub Free private because it is process-enforced rather than
server-enforced.

**Amendment (`2026-12-21`, `go-silex/unkillable-kit#881`):** the decision below replaces the
original target (native Auto-merge plus a standalone receipt check), kept afterwards as history.
Where a rule below and the original text differ, the rule below applies.

1. **Base ruleset, without exception.** On `main`: a pull request is required; the required
   checks are `ci` (`.github/workflows/ci.yml`) and `TruffleHog`
   (`.github/workflows/secret-scan.yml`), each bound to its real producer, plus `product-validate`
   (`docs/kit/templates/product-ci.example.yml`) on a Product; force-push and branch deletion are
   blocked. Its bypass list is empty: no App, administrator or writer is exempt, and the CI App
   must not escape this rule.
2. **Update ruleset, distinct.** A second ruleset on `main` restricts updates so that only the
   configured CI App merges, and only through a pull request. Its bypass covers this restriction
   alone; it never lifts the base ruleset. Today a single ruleset with an App bypass also lifts
   the pull-request and check rules for the App
   ([CI App setup](../../ci-app-setup.md#optional-main-ruleset)); that configuration is not the
   Step 1 target. That GitHub evaluates the two rulesets cumulatively in this way is an assumption
   until demonstrated; if the demonstration fails, Step 1 does not activate.
3. **The merge gate keeps authorization and landing.** Rulesets judge no receipt and grant no
   admission; `landing.mode` stays `merge-on-green` and the
   [reviewed-head authorization](../../ci-app-setup.md#reviewed-head-authorization) protocol is
   unchanged. Right before merging, the current gate (`scripts/kit/lib/merge-gate.ts`, landing
   path) rereads, in this order: fresh required checks on the head; the exact selected receipt;
   the reviewed-lane lifecycle (reopen, force-push, head deletion or restore strictly older than
   the receipt); the landing scope, including the Dependabot evaluated base SHA; it then merges
   pinned to that head SHA. Step 1 keeps every one of these reads.
4. **Per-commit status cannot replace the late reread.** GitHub records required checks per
   commit SHA. Take head `X` whose receipt evaluation is already green while `ci` is still
   running; the receipt is then withdrawn or edited, or the PR is reopened, without any new
   commit. When `ci` turns green, native Auto-merge accepts `X` on the earlier green status unless
   a replacement evaluation has completed first. A merge queue does not remove this: it still
   lands on statuses recorded for a commit, not on a reread of the authorization at merge time.
   Native Auto-merge and a standalone receipt check are therefore not Step 1 mechanisms.
5. **No atomicity.** GitHub offers no merge conditioned on the authorization state. A write after
   the gate's last read, before the merge completes, is not detected: this
   [merge residual](../../testing/ops-model.md#merge-residual-github-free-private) remains.
   Manual landing stays a bounded fallback that disables only the update ruleset, never the base
   ruleset, under the procedure in
   [Manual landing with an App-only ruleset](../../ci-app-setup.md#manual-landing-with-an-app-only-ruleset).
6. **Products without Rulesets.** Where a Product's plan offers no Rulesets, nothing changes: the
   merge gate remains process rather than server protection, the merge residual applies, and D2
   does not apply to that repository.
7. **On hold.** Native Auto-merge, `landing.mode: native`, a standalone receipt check, and removing
   the merge-gate, head-authorization, Dependabot and PR-hygiene workflows and scripts from
   Product-inherited paths stay on hold in `go-silex/unkillable-kit#881`. None moves without a
   further D1 amendment and live proof of a replacement that keeps the late reread.

**Decision versus authorization to act.** This amendment records a normative target and its proof
obligations; it authorizes no operation and states no protection as installed. A disposable
demonstration, activation on the Kit `main` and activation on each Product are distinct real
operations, each needing its own explicit operator authorization
(`go-silex/unkillable-kit#912`, `go-silex/unkillable-kit#913`). Until an activation is proven,
live protection stays as it is.

**Original target (accepted `2026-12-20`, superseded by the amendment above):**

1. **Server-enforced GitHub Rulesets** (GitHub Team on private orgs; free on public
   `go-silex/unkillable-kit`) blocking direct push, force-push and branch deletion on `main` and
   requiring the actual job check contexts emitted by the workflows: **`ci`** (from
   `.github/workflows/ci.yml`), **`TruffleHog`** (from `.github/workflows/secret-scan.yml`), and
   **`product-validate`** (from `docs/kit/templates/product-ci.example.yml`, where applicable).
2. **Native GitHub Auto-merge** (`landing.mode: native` in `.dev/stack.yml`), plus a minimal
   Dependabot auto-merge trigger relying on `ci` (`zero-edit`, `lock-provenance`,
   `release-age-excludes`) rather than the `merge-gate` transport engine.
3. **Standalone server-side exact-head receipt check (~150 LOC, outside Kit-owned paths):** GitHub
   forbids PR authors from approving their own PRs, so a solo maintainer or an agent pushing under
   the maintainer's account cannot use native `required_approving_review_count` alone to enforce an
   independent review receipt. A small standalone status check (configured as a required Ruleset
   check outside Kit-owned Product paths) verifies that a valid `kit-head-authorization:v1` receipt
   exists for the exact current PR head SHA and preserves all current invalidation rules from
   `scripts/kit/lib/head-authorization-core.ts` and `docs/kit/ci-app-setup.md` (which do not use a
   time-based expiry field): head movement, explicit revocation/withdrawal, comment edit,
   Dependabot target-base advance at the same head SHA, and PR reopen, force-push or
   head-delete/restore at the same head SHA. Because GitHub evaluates required checks by commit
   SHA — unlike `scripts/kit/lib/merge-gate.ts:960-977`, which rereads authorization and lifecycle
   synchronously right before merging — the Step 1 design must also close the stale-green window
   when a receipt is invalidated without changing the head SHA. The amendment keeps that reread
   instead (point 4 above).

### D2 — Contributor fast path on local pre-push

Once server-enforced Rulesets protect `main` (Step 1), local Git hooks shift from running the full
monorepo gate on non-narrowed pushes to a fast, high-signal contributor loop:

- **Pre-commit (unchanged, <4 s):** staged Biome check (read-only), staged `check_file_length.ts`
  (`scripts/kit/lefthook-pre-commit.ts`) and staged TruffleHog secret scan.
- **Pre-push fast path (target ~20–35 s vs `195–239 s` baseline on Kit pushes):**
  1. Deletion-only pushes continue to skip validation lanes (`pre-push-validate.ts`).
  2. `deny-upstream.sh` (non-skippable product safety guard, ~10 ms).
  3. `trufflehog.sh` two-pass secret scan (`--only-verified` + custom `sk_` detector, ~2.5 s).
  4. Biome lint on touched files.
  5. Targeted `typecheck` and Vitest tests scoped strictly to touched workspaces (falling back
     fail-closed to broader checks when base refs cannot be resolved or root configs/lockfiles
     change).
- **Full gate authority:** `bun run validate:full` stays available on demand locally and is
  **enforced unconditionally by `ci` + Ruleset required checks before merge**. This amends
  `ADR-0024` D7 and `docs/kit/testing/ops-model.md` only when Step 2 lands.

### D3 — Surgical split of documentation and code-hygiene gates

- **Keep in Kit contract:** `file_length` (300-line cap, Product exemptions allowed under
  `config/product/`), `folder_size` (40-file cap), `debt:check` (structured `DEBT:<slug>` on
  suppressions) and broken internal Markdown link checking. Together these run in `<0.5 s` and
  prevent AI-generated monoliths and silent lint/type suppressions.
- **Move out of Product contract (keep in Kit maintainer tooling):** move the 400-byte Markdown
  line-length and 60 KB file-size ratchet (`config/kit/doc-hygiene-baseline.json`) out of the
  Product contract into Kit maintainer tooling (preserving the Kit check), scope
  `check-qualified-refs.ts` and `check-adr-frontmatter.ts` to the Kit repository only, and decouple
  `release-prepare.ts --check-changelog` from Product `doc:check` unless a repository opts into
  `release-prepare`.
- **Amendment (`2026-12-21`, `go-silex/unkillable-kit#897`):** the Markdown ratchet and its
  baseline are retired from both contracts, and the `check:bar-ssot` inventory checker with them.
  Broken internal links, Kit index coverage, ADR frontmatter, the generated ADR index and
  qualified references stay blocking. The inventory and step counts above keep their measured
  `31d8e241` values.
- **Amendment (`2026-12-21`, `go-silex/unkillable-kit#883`):** ADR frontmatter, the generated ADR
  index, qualified references and the Kit `CHANGELOG.md` grammar stay blocking in the Kit only. In
  a Product tree, classified by the inheritance marker, `doc:check` keeps broken internal links,
  required root documents, Kit index coverage and `.dev/stack.yml` targets blocking, and starts
  neither those Kit-only checks, `adr:index` nor `release-prepare.ts`. The Step 3 ratchet proof is
  superseded by the amendment above.

### D4 — Split Product-checkout probes from Kit-internal Tooling self-tests

Product repositories do not edit `scripts/kit/`. On hosted Product PRs, `scripts/kit/select-tooling.ts`
and `.github/workflows/ci.yml` currently dispatch **0 Tooling shards** when the lane is skipped
(ordinary Product app edits or metadata-only App manifest edits), the **21-task
`productCompatToolingTasks` recipe** (`scripts/kit/root-gate-product-probes.ts`, 2 shards) when
selected on an eligible Product PR, or all **58 tasks** (4 shards) when selected in `full` mode. When
selected, those live Product-checkout probes include the five Better Auth probes explicitly
protected by accepted `ADR-0027` § Supporting rules and `ADR-0025` D4, which verify real Product
dependency resolution that a synthetic Kit fixture cannot prove.

Therefore D4 separates the two concerns instead of dropping Product-checkout proof blindly:

- **Remove from mandatory Product Tooling inheritance:** 35 of the 37 non-`product-compat`
  self-tests (moving the **30 Kit-only suites** exclusively to Kit CI and keeping the **5 Row 6/7
  suites** available as opt-in capability self-tests under D5 / Step 5; while Row 5 removal is on
  hold under D1 as amended `2026-12-21`, the **2 Row 5 suites** keep running on Product PRs
  wherever they run today, so their execution moves to another mandatory Product job before the
  shard dispatch and `validate:tooling` leave Products), `ci.yml`'s Product
  Tooling shard dispatch and synthetic `outer-proof`, Kit-only
  `coverage-app-proof.yml` (partition proof for `apps/mcp-example`, after decoupling
  `test:ci-preflight`'s unconditional read of that file), `e2e.yml` plus Row 8 E2E/quickstart
  runners and `package.json` commands (including `test:e2e:design-system`), and the manual
  shard-packing / `root-gate-tooling-scope` routing built solely to contain Kit self-tests on
  Products — only after decoupling retained Product/opt-in callers from both the Row 4b script
  files and the removed Product `package.json` commands (`validate:tooling`, `kit:outer-proof`,
  `check:bar-ssot`): `.github/workflows/ci.yml`, `scripts/kit/ci-preflight.test.ts`,
  `scripts/kit/root-gate.ts`, `scripts/kit/root-gate-tasks.ts`, `scripts/kit/pre-push-validate.ts`
  (selector call and direct `validate:tooling` lane invocation at `:222,237,282-285`),
  `scripts/kit/root-gate-better-auth.test.ts` (fixture `tooling-shards.ts` copy), and opt-in
  `scripts/kit/lib/deploy-gate-check.ts`. Shared helpers `scripts/kit/ci-job-budget.ts` and
  `scripts/kit/lib/{self-test,self-test-launch-audit}.ts` stay available in Product paths unless
  every retained Core, Row 4a and opt-in Row 6/7 caller is migrated or decoupled first.
  Progressively migrate pure Kit unit self-tests from custom subprocess runners to in-process
  `bun test` suites so Kit Tooling runs in a single fast job without manual sharding.
- **Preserve on live Product checkouts:** every Product-checkout contract probe required by
  accepted ADRs — specifically the Better Auth probes (`ADR-0027` / `ADR-0025` D4) and any live
  lock/config/dependency probes from `productCompatToolingTasks` not already covered by
  `validate:full` — must keep running against the **actual Product checkout** (folded into
  `validate:full` or a single dedicated Product-contract check job) before Product `validate:tooling`
  shards are retired.

- **Amendment (`2026-12-22`, `go-silex/unkillable-kit#938`):** hosted Product CI no longer plans,
  runs or joins the 29 remaining Kit-only suites and the five Row 6/7 suites. The Tooling job stays
  on Products as the dedicated Product-contract check, with the 21 live probes and, outside
  `product-compat`, the two Row 5 suites (`ADR-0024` D5). The counts above describe the state
  before this change. The local recipe, the script files and the packing of Kit shards stay.
- **Amendment (`2026-12-25`, `go-silex/unkillable-kit#939`):** the Product pre-push hook no longer
  calls `select-tooling.ts` or `validate:tooling`. The selection rules are unchanged; they moved to
  modules that the hosted selector and the hook share. When they select the lane, the hook runs the
  21 live probes, the two Row 5 suites and the five Row 6/7 suites. The Row 6/7 suites stay there
  because a Product without its own validation script has no other run of them; retiring them
  belongs to Step 5. The Kit hook still runs the whole `validate:tooling`.

### D5 — Opt-in templates for release preparation and deployment promotion

`release-prepare.yml` and active deployment/staging promotion workflows (`deploy-gate`,
`deploy-verify`, `deploy-verify-branch`, `staging-pin`, `production-alerts`) become documented
**Optional Product capabilities** under `docs/kit/templates/` rather than Kit-owned files enforced
by `zero-edit-zones.json`. Products that already opt in preserve their workflow; new Products opt
in explicitly only when their deployment topology uses them. The retired no-op `deploy-main.yml`
stub is removed rather than converted into a template.

## Migration order and proof requirements

No step may weaken an active guarantee before its replacement is proven on live runs. Every step
below requires explicit proof across **four axes** before anything moves: **(1) head protection**,
**(2) permissions**, **(3) fail-closed behaviour**, and **(4) Product workflows**.

| Order | Step                                                                                                                                        | Tracking issue                | Dependency                                      |
| :---: | ------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- | ----------------------------------------------- |
| **1** | Base and update rulesets around the merge gate, which stays the only lander (D1 as amended `2026-12-21`)                                    | `go-silex/unkillable-kit#881` | Rulesets; separate authorization per activation |
| **2** | Contributor fast path on local pre-push (`lefthook.yml`, `pre-push-validate.ts`)                                                            | `go-silex/unkillable-kit#882` | **Step 1 live** (`go-silex/unkillable-kit#881`) |
| **3** | Doc & hygiene split (D3)                                                                                                                    | `go-silex/unkillable-kit#883` | Independent                                     |
| **4** | Relocate required Product-checkout probes, drop Kit-only Tooling/`e2e.yml` from Products, and consolidate Kit self-tests to `bun test` (D4) | `go-silex/unkillable-kit#884` | Independent (best after Step 1)                 |
| **5** | Move `release-prepare` & active `deploy-*` / `staging-pin` to opt-in templates and retire `deploy-main.yml` (D5)                            | `go-silex/unkillable-kit#885` | Independent                                     |

### Required four-axis proofs per step

- **Step 1 (base and update rulesets around the merge gate — D1 as amended `2026-12-21`):**
  proofs accumulate: a disposable demonstration, then the Kit activation, then each Product
  activation, each with its own evidence; a later stage never reuses an earlier stage's evidence
  as its own. The current gate's guarantees stay active throughout; none is removed without proof.
  - _Head protection:_ returned ruleset definitions and effective rules match the reviewed
    definitions; with the base ruleset, direct push, force-push, deletion and a merge with a red or
    missing required check are refused for every actor, the App included, both with the base
    ruleset alone and with both rulesets active; each required context (`ci`, `TruffleHog`, and
    `product-validate` on a Product) is bound to its real producer job, and a producer is not
    treated as workflow identity, so the gate's own check attribution stays required; a writer
    cannot merge a green PR once the update ruleset is active; an admitted, green, non-draft PR
    lands through the gate, and an eligible real Dependabot PR lands through its own lane at each
    stage where the lane applies. The gate's same-SHA invalidation stays proven, starting from an
    already-green receipt evaluation on head SHA `X`, for invalidation without changing `X` —
    **(a)** explicit withdrawal comment or edit, **(b)** Dependabot target-base advance (`baseSha`
    mismatch), and **(c)** PR reopen, force-push return or head-delete/restore (receipt must be
    strictly newer than the latest timeline event, matching `head-authorization-core.ts` and
    `ci-app-setup.md`) — plus a new head commit push, in two separately evidenced cases:
    invalidation before `ci` completes leaves `X` unmerged; and a candidate already queued green,
    then invalidated before landing, is refused by the final reread at landing (shown by the
    gate's `test:merge-gate` cases on the activated code, or by a controlled exercise).
  - _Permissions:_ the base ruleset has no bypass entry; the update ruleset's only bypass is the
    configured CI App in pull-request mode; least-privilege App and workflow token scopes, no write
    token exposed to untrusted PR code; Step 1 adds no token, permission or authorization path.
  - _Fail-closed:_ the gate still holds a missing, revoked, edited, unreadable-history or
    mismatched-scope receipt (no time-based expiry is assumed from current rules); the Dependabot
    lane, exercised on real Dependabot PRs, still refuses non-lockfile, cross-owner or
    release-age violations; a demonstration in which the App's bypass lifts a base rule, or in
    which a required positive test fails, stops activation; refusals are real, authorized write
    attempts recorded with their outcome, not inferred from a ruleset read; rollback and manual
    landing disable only the update ruleset.
  - _Product workflows:_ upgrade guidance for Products with Rulesets (`product-validate`
    required, same evidence as the Kit, no `zero-edit` failure) and for Products without them
    (merge residual unchanged, D2 not applicable); `test:dogfood-zero-edit` stays green; no change
    to `landing.mode`, Product-inherited workflows or `config/kit/zero-edit-zones.json`.
  - _Held removal (D1 point 7):_ if a later amendment removes `merge-on-green.yml`,
    `dependabot-automerge.yml`, `dependabot-alert-slack.yml`, `pr-title.yml`,
    `close-linked-issues.yml`, the merge-gate / Dependabot-Slack scripts or their `package.json`
    entry points, that removal still requires a live-proven replacement keeping the late reread,
    zero dangling `zero-edit-zones.json`, `package.json` or `workflow_run` entries, an upgrade
    runbook verified on Kit and Product clones, and a migrated `docs/kit/ci-app-setup.md` passing
    `doc:check` with zero broken internal links.
- **Step 2 (Contributor fast path on pre-push):**
  - _Head protection:_ `ci` still enforces the full Root gate before merge (zero checks removed
    from `.github/workflows/ci.yml`).
  - _Permissions:_ `deny-upstream.sh`, staged pre-commit checks (`lefthook-pre-commit.ts`) and
    two-pass `trufflehog.sh` remain mandatory and non-skippable on every non-deletion push.
  - _Fail-closed:_ unresolved base ref, root config edits or lockfile edits widen automatically
    instead of skipping.
  - _Product workflows:_ `test:deny-upstream`, `test:trufflehog-pin`, `test:lefthook-deletes` and
    Product pre-push fixtures pass; post-change wall-clock measured against baseline (`195–239 s`).
- **Step 3 (Doc & hygiene split — D3):**
  - _Head protection:_ `file_length`, `folder_size`, `debt:check` and broken internal link checking
    remain blocking in `validate:full`; the Kit retains the 400-byte / 60 KB Markdown ratchet in
    Kit maintainer tooling.
  - _Permissions:_ read-only local/CI scripts unchanged.
  - _Fail-closed:_ malformed `config/product/*_exemptions.txt` and broken links fail closed.
  - _Product workflows:_ Product clones pass `doc:check` without `doc-hygiene-baseline.json`,
    cross-repo `#N` rules, Kit ADR index or `release-prepare` changelog grammar.
- **Step 4 (Relocate Product-checkout probes, drop Kit-only Tooling/`e2e.yml` & consolidate Kit self-tests — D4):**
  - _Head protection:_ Kit PRs still prove the Root Core/Coverage contract, `coverage-app-proof.yml`
    for `apps/mcp-example`, and all Kit self-tests before merge; **live Product checkouts still
    execute every required `ADR-0027` / `ADR-0025` D4 Better Auth probe and live Product-checkout
    guard from `productCompatToolingTasks` in their new home** (documented and proven on a real
    Product checkout, not only synthetic Kit fixtures).
  - _Permissions:_ `ci.yml` retains read-only scopes and no-Node join invariants.
  - _Fail-closed:_ `validate:full` (`better-auth:check`, `zero-edit`, `lock-provenance`,
    `test:coverage`) and relocated Product-checkout probes fail closed on real dependency-resolution
    drift; shared helpers `scripts/kit/ci-job-budget.ts` and
    `scripts/kit/lib/{self-test,self-test-launch-audit}.ts` stay available to Products (or all
    retained Core, Row 4a and opt-in Row 6/7 callers are decoupled first); retained callers
    (`.github/workflows/ci.yml`, `scripts/kit/ci-preflight.test.ts`, `scripts/kit/root-gate.ts`,
    `scripts/kit/root-gate-tasks.ts`, `scripts/kit/pre-push-validate.ts`,
    `scripts/kit/root-gate-better-auth.test.ts`, and opt-in `scripts/kit/lib/deploy-gate-check.ts`)
    are decoupled from both Row 4b script files (`coverage-app-proof.yml`, orchestrators,
    `outer-proof`, `check:bar-ssot`) and removed Product `package.json` commands (specifically
    direct `validate:tooling` lane execution in `pre-push-validate.ts:222,237,282-285`, and
    `validate:tooling`/`kit:outer-proof` calls in `ci.yml`, `ci-preflight.test.ts:610`, and
    `root-gate.ts`) before those files or commands leave Products; and both `ci-preflight` and
    `ci-join-no-node` remain fail-closed.
  - _Product workflows:_ Product upgrade drops `ci.yml` Product Tooling shards (removing the 35
    Kit-only and Row 6/7 non-`product-compat` suites from mandatory Product Tooling, with the
    2 Row 5 suites proven to still run on the Product PRs that run them today while D1 holds their
    removal, without blocking opt-in Row 6/7
    availability under Step 5), `coverage-app-proof.yml`, `e2e.yml`, the 17 Row 4b Tooling
    orchestrators/proof files (keeping shared `scripts/kit/ci-job-budget.ts` and
    `scripts/kit/lib/{self-test,self-test-launch-audit}.ts` available unless all callers are
    decoupled first), Row 8 E2E/quickstart runners (`scripts/kit/e2e-ci.ts`,
    `scripts/kit/smoke-quickstart.ts`, `scripts/kit/lib/{quickstart-contract,test-e2e-workflow}.ts`,
    `scripts/kit/test-{e2e-ci,quickstart}.ts`), and the Row 8 `package.json` commands
    (`smoke:quickstart`, `test:e2e:ci`, `test:e2e-ci-runner`, and `test:e2e:design-system`) cleanly
    without breaking `zero-edit`, `test:ci-preflight`, `product-validate`, opt-in Row 6/7 suites,
    or live Better Auth proof; Kit Tooling wall-clock verified under budget before retiring shard
    weight tables.
- **Step 5 (Opt-in templates for `release-prepare` & active `deploy-*` / `staging-pin`, retire `deploy-main.yml` — D5):**
  - _Head protection:_ opted-in repositories retain exact-SHA promotion (`deploy-gate`), staging
    pinning (`staging-pin`), live commit verification (`deploy-verify` including
    `scripts/kit/lib/deploy-verify.ts`), `release-prepare` and `production-alerts`.
  - _Permissions:_ deploy/release write scopes stay isolated to opted-in workflows.
  - _Fail-closed:_ omitted optional workflows, opt-in Row 6/7 script boundaries (including
    `scripts/kit/lib/deploy-verify.ts`, `scripts/kit/lib/deploy-verify-*.ts`,
    `scripts/kit/lib/deploy-gate-*.ts`, `scripts/kit/lib/deploy-ref-probe.ts`,
    `scripts/kit/lib/satellite-workflow-test.ts`, and shared `scripts/kit/lib/latest-run.ts`),
    decoupling `test:ci-preflight` from mandatory `.github/workflows/staging-pin.yml`
    (`scripts/kit/ci-preflight.test.ts:106`), and removal of `deploy-main.yml` leave zero dangling
    entries in `zero-edit-zones.json`, `workflow_run` subscriptions, `package.json` or
    `deploy-gate:check`.
  - _Product workflows:_ opted-in Products keep parity across upgrade (including accompanying
    Row 6/7 scripts, `scripts/kit/lib/deploy-verify.ts`, and the 5 opt-in Row 6/7 self-tests
    decoupled from mandatory `validate:tooling` under Step 4); `create-product` generates clean
    defaults without unused promotion workflows or retired stubs.

## Alternatives rejected

- **Keep `merge-on-green` as the only protection, without server rulesets:** leaves `main`
  bypassable by any repository writer, burns private Actions minutes on repeated `workflow_run`
  wakeups and keeps private organizations capped at 20 concurrent jobs. Amended D1 keeps the merge
  gate as lander but adds the base and update rulesets around it.
- **Drop exact-head receipt verification entirely (`Rulesets` + manual
  `gh pr merge --match-head-commit` only):** simpler (zero code), but relies solely on operator
  discipline for solo-maintainer and agent-authored PRs because GitHub prohibits self-approval.
- **Native Auto-merge or a merge queue with a standalone per-SHA receipt check (original D1,
  accepted `2026-12-20`, superseded `2026-12-21`):** required checks are recorded per commit SHA,
  so a receipt withdrawn or edited, or a PR reopened, after the receipt evaluation turned green
  and before `ci` completes, leaves an earlier green status that can land the head without a
  reread (D1 point 4).
- **One ruleset whose CI App bypass also covers the pull-request and check rules:** the App could
  then land a head without the required checks; amended D1 keeps the App under the base ruleset.
- **Rely solely on synthetic Kit fixtures to replace Product-checkout Better Auth probes:**
  violates `ADR-0027` § Supporting rules because synthetic Kit fixtures do not test a Product's
  actual lockfile and dependency resolution.
- **Drop `file_length`, `folder_size` and `debt:check` from the Kit contract:** those three checks
  cost `<0.3 s` combined and demonstrably keep application code compact and free of silent lint/TS
  suppressions; the real maintenance friction came from `doc-hygiene-baseline.json` byte ratchets
  and `check-qualified-refs`.
- **Relax local pre-push before Step 1 lands:** weakens the only full gate while `main` lacks
  server-enforced Rulesets.
- **Move code inside `go-silex/unkillable-kit#710`:** mixes architectural boundary alignment with
  high-risk delivery rewrites and violates the issue's no-code-move boundary.

## Acceptance record

Accepted on `2026-12-20` after operator approval of D1–D5 and creation of all five tracked
migration follow-up issues carrying their four-axis proof requirements:

1. **Step 1 (D1):** `go-silex/unkillable-kit#881`
2. **Step 2 (D2):** `go-silex/unkillable-kit#882` (blocked by `go-silex/unkillable-kit#881`)
3. **Step 3 (D3):** `go-silex/unkillable-kit#883`
4. **Step 4 (D4):** `go-silex/unkillable-kit#884`
5. **Step 5 (D5):** `go-silex/unkillable-kit#885`

No code, workflow, hook or ownership zone moves in `go-silex/unkillable-kit#710`; each step above
amends existing Kit contracts only after proving all four required axes.

D1 was amended on `2026-12-21` under `go-silex/unkillable-kit#881`, which tracks the Kit child
`go-silex/unkillable-kit#912` and the Product child `go-silex/unkillable-kit#913`. The amendment
moves no code, workflow, hook, ruleset or ownership zone.
