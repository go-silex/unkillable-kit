---
title: 'ADR-0034 — Public Kit contract vs internal delivery tooling'
status: proposed
normative: false
date: 2026-12-19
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
summary: 'Separate the public Kit quality contract from internal delivery tooling and define a contributor fast path'
---

# ADR-0034 — Public Kit contract vs internal delivery tooling

> **Status: proposed (non-normative).** This record inventories the Kit's current delivery
> mechanisms, records the measured baseline, and proposes their classification, contributor fast
> path and migration order under `go-silex/unkillable-kit#710`. **No code, workflow, hook or
> ownership zone moves in this change.** Existing accepted ADRs (`ADR-0009`, `ADR-0024`,
> `ADR-0027`) remain binding until amended by the migration steps below.

## Context

The Kit's primary mission is shared `@kit/*` packages composed by independent Product apps
(`ADR-0001`). Over time, Kit-owned paths (`config/kit/zero-edit-zones.json`) have absorbed both
the **public Kit quality contract** (checks that protect Product apps from runtime, security,
schema and supply-chain regressions) and **internal maintainer delivery machinery** built
originally to work around GitHub Free limits on private repositories (custom merge-queue
workflows, exact-head comment authorization, Dependabot orchestration, 58 inherited tooling
self-tests, synthetic multi-shard outer proofs, and full-monorepo local pre-push runs).

This coupling carries three compounding costs:

1. **Code and maintenance surface:** at commit `31d8e241`, `scripts/kit/` contains **335 code
   files (`103,697` LOC, including `79` test files / `54,623` test LOC)** and
   `.github/workflows/` contains **17 workflows (`2,324` LOC)** — comparable in size to all
   `@kit/*` runtime packages combined.
2. **Contributor feedback loop:** every local push runs `validate:full` (35 tasks, including full
   30-workspace coverage) plus `validate:tooling` (58 self-tests) when tooling inputs change,
   costing **3–4 minutes wall-clock** before the commit leaves the workstation.
3. **Consumer inheritance drag:** Product consumers inherit maintainer workflows and tooling
   self-tests that do not test Product application code, forcing every CI change to preserve dual
   Kit/Product compatibility across custom routing, shard tables and synthetic proof matrices.

## Measured baseline (`31d8e241`, `2026-12-19`)

All measurements below come strictly from the public `go-silex/unkillable-kit` repository after
`go-silex/unkillable-kit#873`, `go-silex/unkillable-kit#874` and `go-silex/unkillable-kit#879`:

### Repository surface

| Surface                             |        Count |     LOC | Notes                                                         |
| ----------------------------------- | -----------: | ------: | ------------------------------------------------------------- |
| `scripts/kit/` (all code files)     |    335 files | 103,697 | 256 runtime/helper (`49,074` LOC) + 79 tests (`54,623` LOC)   |
| `.github/workflows/*.yml`           | 17 workflows |   2,324 | Includes `ci.yml` (`475` L), `merge-on-green.yml` (`270` L)   |
| `validate:full` (`package.json`)    |     35 tasks |       — | Serial Root Core tasks + 30-workspace Vitest coverage         |
| `validate:tooling` (`package.json`) |     58 tasks |       — | Custom subprocess self-tests (`scripts/kit/lib/self-test.ts`) |

### Local pre-push wall-clock (Kit checkout, Lefthook pre-push)

Measured on full Kit pushes with `validate:full` and `validate:tooling` running in parallel
(`scripts/kit/pre-push-validate.ts`):

| Sample (Kit commit)                               | Allocated CPUs             | Pre-push wall | Top `validate:full` tasks                                                               | `validate:tooling` CPU sum |
| ------------------------------------------------- | -------------------------- | ------------: | --------------------------------------------------------------------------------------- | -------------------------: |
| `7e0e0f3f` (before `go-silex/unkillable-kit#879`) | 12 (`full 8`, `tooling 4`) |   **195.2 s** | `test:coverage` `150.3 s`, `typecheck:reference` `15.2 s`, `better-auth:check` `9.4 s`  |       `580.7 s` (58 tasks) |
| `8cf5502f` (at `go-silex/unkillable-kit#879`)     | 10 (`full 6`, `tooling 4`) |   **239.4 s** | `test:coverage` `152.2 s`, `typecheck:reference` `22.9 s`, `better-auth:check` `10.5 s` |       `910.7 s` (58 tasks) |

In both runs, `deny-upstream.sh` (`~10 ms`) and two-pass `trufflehog.sh` (`~2.2–2.5 s`) are
negligible; **>75 % of local pre-push wall-clock** is full-monorepo `test:coverage` across all 30
workspaces plus full serial Root Core checks.

### GitHub Actions CI per PR and push (`go-silex/unkillable-kit`, `ci.yml`)

Measured across 30 consecutive completed runs on `go-silex/unkillable-kit`
(`2026-12-17..2026-12-18`) plus the `go-silex/unkillable-kit#879` PR verification run
(`50534520455` on `8cf5502f`):

| Run category                                     |  Sample | Jobs |   Median wall (min–max) |   Median cumulative runner time |
| ------------------------------------------------ | ------: | ---: | ----------------------: | ------------------------------: |
| Ready Kit PR (no Tooling)                        | 12 runs |    6 | **187 s** (`157–253 s`) |     **7.3 min** (`6.1–8.0 min`) |
| Ready Kit PR (Tooling + `outer-proof`)           |  8 runs |   15 | **216 s** (`199–272 s`) |  **23.1 min** (`21.9–24.0 min`) |
| `go-silex/unkillable-kit#879` PR (`50534520455`) |   1 run |   15 |               **193 s** | **22.6 min** (`31` rounded min) |
| Push to `main` (Tooling + `outer-proof`)         | 10 runs |   15 | **252 s** (`205–444 s`) |  **23.2 min** (`21.8–24.7 min`) |

For private repositories, published GitHub plan limits frame the structural trade-off behind merge
automation: GitHub Free provides no private Rulesets or native Auto-merge, caps standard
concurrency at **20 jobs**, and includes **$12/month** of compute; GitHub Team ($4/user/month)
adds server-enforced Rulesets, native Auto-merge, **60 concurrent standard jobs**, 2 GB artifact
storage, and **$18/month** of included compute.

## Inventory and classification

Every Kit delivery mechanism is classified into one of three buckets:

- **Kit contract:** owned by the Kit (`config/kit/zero-edit-zones.json`) and inherited by Products
  to protect application correctness, security, schema integrity and upgradeability.
- **Optional Product capability:** shipped as opt-in templates or scripts that a Product enables
  explicitly, never forced in Kit-owned zero-edit paths.
- **Maintainer tooling (move out):** internal Kit maintenance, self-testing or release/merge
  operations that should move out of Product-inherited paths (or retire in favor of native
  platform controls).

### Classification table

| #   | Mechanism                              | Surface (`31d8e241`)                                                                 | Consumers                   | Classification                              |
| --- | -------------------------------------- | ------------------------------------------------------------------------------------ | --------------------------- | ------------------------------------------- |
| 1   | **Core quality & security gates**      | `ci.yml`, `coverage-app.yml`, `secret-scan.yml`, `e2e.yml`, core `validate:full`     | Kit + all Products          | **Kit contract**                            |
| 2   | **Pre-push gate & local hooks**        | 20 files, `5,381` LOC (`lefthook.yml`, `.lefthook/`, `pre-push-validate.ts`)         | Kit + all Products          | **Kit contract — contributor fast path**    |
| 3a  | **Code-hygiene & link gates**          | Subset of 14 files (`3,750` LOC): `file_length`, `folder_size`, `debt:check`, links  | Kit + all Products          | **Kit contract**                            |
| 3b  | **Process documentation gates**        | Remaining `doc:check` (`doc-hygiene-baseline`, `qualified-refs`, `adr`, `changelog`) | Primarily Kit process       | **Maintainer tooling (move out)**           |
| 4   | **Tooling lane & `outer-proof`**       | 17 orchestrator files (`8,395` LOC) + 58 `validate:tooling` tasks (`54.6 kLOC`)      | Kit maintainers             | **Maintainer tooling (move out)**           |
| 5   | **Merge gate, Head auth & Dependabot** | 28 files, `15,327` LOC (`merge-on-green.yml`, `merge-gate*.ts`, `head-auth*`)        | Kit + Free-private Products | **Maintainer tooling (move out / replace)** |
| 6   | **Release preparation**                | 4 files, `4,258` LOC (`release-prepare.yml`, `release-prepare.ts`)                   | Kit; optional for Products  | **Optional Product capability**             |
| 7   | **Deploy & staging promotion**         | 17 files, `6,622` LOC (`deploy-gate*`, `deploy-verify*`, `staging-pin*`, alerts)     | Optional per Product        | **Optional Product capability**             |

### Per-mechanism inventory (guarantees, tests, consumers)

1. **Core quality & security gates (`Kit contract`):**
   - _Surface:_ `.github/workflows/{ci,coverage-app,secret-scan,e2e}.yml`, core `validate:full`
     checks (`lint`, `typecheck`, `test:coverage`, `zero-edit`, `better-auth:check`,
     `migrations-contract:check`, `migration-prefixes:check`, `wrangler-migrations:check`,
     `lock-provenance:check`, `lock-ranges:check`, `release-age-excludes:check`, `import-boundary`,
     `openapi:check`, `env:check`, `build:kit`, `smoke:mcp`, `knip`, `license:check`,
     `actions-pin:check`, `stack-contract:check`, `banlist`, `zod-*`, `ts-major`, `bun-version`),
     plus lifecycle tools (`create-product.ts`, `kit-upgrade.ts`, `extract-dry-run.ts`).
   - _Guarantee:_ protects Product apps against runtime regressions, Better Auth / D1 / Worker
     isolation leaks, committed secrets (verified + custom `sk_` detector), zero-edit drift,
     supply-chain lock regressions and coverage floor drops.
   - _Self-tests:_ `test:root-gate`, `test:product-root-gate`, `test:root-gate-better-auth:*`,
     `test:migrations-contract`, `test:migration-prefixes`, `test:wrangler-migrations`,
     `test:lock-provenance`, `test:lock-ranges`, `test:release-age-excludes`,
     `test:dogfood-zero-edit`, `test:import-boundary`, `test:kit-upgrade`,
     `test:create-product-preflight`, `test:extract-dry-run`, `test:typecheck-gate`.
   - _Internal simplification:_ consolidate small toolchain checks internally and retire
     `typecheck:reference` once `go-silex/unkillable-kit#245` clears its exit condition.

2. **Pre-push gate & local hooks (`Kit contract — contributor fast path`):**
   - _Surface:_ `lefthook.yml`, `.lefthook/pre-push/{deny-upstream,trufflehog,validate}.sh`,
     `scripts/kit/pre-push-validate.ts`, `scripts/kit/lefthook-*.ts`,
     `scripts/kit/root-gate-local-*.ts`, `scripts/kit/trufflehog-check.ts`.
   - _Guarantee:_ prevents accidental pushes to Kit `upstream`, stops secrets before they leave the
     workstation (verified + custom `sk_` pass), and runs fast local feedback.
   - _Self-tests:_ `test:deny-upstream`, `test:trufflehog-pin`, `test:lefthook-deletes`,
     `test:worktree-hooks`, `test:root-gate` (local selection).

3a. **Code-hygiene & internal Markdown link gates (`Kit contract`):**

- _Surface:_ `scripts/kit/check_file_length.ts` (300-line cap),
  `scripts/kit/check_folder_size.ts` (40-file cap), `scripts/kit/check-debt.ts`, internal link
  checking in `scripts/kit/check-doc-hygiene.ts`, `config/kit/{file,folder}_exemptions.txt`.
- _Guarantee:_ stops AI-generated god-files, enforces structured `DEBT:<slug>` justification on
  lint/TS suppressions, and catches broken internal documentation links (`<0.5 s` total).
- _Self-tests:_ `test:file-length`, `test:folder-size`, `test:debt`, `test:doc-hygiene` (links).

3b. **Process documentation gates (`Maintainer tooling — move out of Product contract`):**

- _Surface:_ 400-byte line / 60 KB file ratchet (`config/kit/doc-hygiene-baseline.json`),
  `scripts/kit/check-qualified-refs.ts`, `scripts/kit/check-adr-frontmatter.ts`,
  `scripts/kit/release-prepare.ts --check-changelog`.
- _Guarantee:_ Kit-internal documentation byte budgets, cross-repository `#N` qualification,
  Kit ADR index sync, and `release-prepare` CHANGELOG grammar.
- _Self-tests:_ `test:doc-hygiene`, `test:qualified-refs`, `test:release-prepare`.

4. **Tooling lane & synthetic `outer-proof` (`Maintainer tooling — move out of Product paths`):**
   - _Surface:_ `.github/workflows/coverage-app-proof.yml`, `scripts/kit/select-tooling.ts`,
     `scripts/kit/root-gate-tooling.ts`, `scripts/kit/root-gate-tooling-scope.ts`,
     `scripts/kit/outer-proof.ts`, `scripts/kit/lib/tooling-shards.ts`,
     `scripts/kit/lib/outer-proof-receipts.ts`, `scripts/kit/check-bar-ssot.ts`,
     `scripts/kit/lib/self-test.ts`, and the 58 `validate:tooling` tasks.
   - _Guarantee:_ verifies Kit script invariants, CI workflow contracts, shard packing and
     synthetic Product parity; adds overhead when inherited by Products that never edit
     `scripts/kit/`.
   - _Self-tests:_ `test:tooling-selector`, `test:ci-preflight`, `test:ci-join-no-node`,
     `test:bar-ssot`, `test:self-test-runner`, `test:root-gate-ci-context`, and all remaining
     `validate:tooling` suites.

5. **Merge gate, Head authorization & Dependabot automation (`Maintainer tooling — move out`):**
   - _Surface:_ `.github/workflows/{merge-on-green,dependabot-automerge,dependabot-alert-slack}.yml`,
     `.github/workflows/{pr-title,close-linked-issues}.yml`, `scripts/kit/merge-gate-cli.ts`,
     `scripts/kit/lib/merge-gate*.ts`, `scripts/kit/lib/head-authorization*.ts`,
     `scripts/kit/dependabot-*.ts`, `scripts/kit/lib/dependabot-run.ts`, `docs/kit/ci-app-setup.md`.
   - _Guarantee:_ emulates branch protection and auto-merge on GitHub Free private repositories,
     verifies exact-SHA `kit-head-authorization:v1` receipts, and automates Dependabot merges/alerts.
   - _Self-tests:_ `test:merge-gate` (`6,357` LOC), `test:dependabot-alert-slack`,
     `test:product-dependabot`.

6. **Release preparation (`Optional Product capability`):**
   - _Surface:_ `.github/workflows/release-prepare.yml`, `scripts/kit/release-prepare.ts`,
     `scripts/kit/lib/release-prepare-*.ts`.
   - _Guarantee:_ automates versioned CHANGELOG release pull requests and release tag validation.
   - _Self-tests:_ `test:release-prepare`.

7. **Deploy & staging promotion (`Optional Product capability`):**
   - _Surface:_ `.github/workflows/{deploy-gate,deploy-main,deploy-verify,deploy-verify-branch}.yml`,
     `.github/workflows/{staging-pin,production-alerts}.yml`, `scripts/kit/promote-deploy.ts`,
     `scripts/kit/pin-staging.ts`, `scripts/kit/deploy-verify.ts`,
     `scripts/kit/lib/{deploy-gate,deploy-verify}-*.ts`.
   - _Guarantee:_ enforces exact-SHA promotion to deploy branches, verifies deployed Worker SHAs,
     pins staging commits, and monitors production alert heartbeats.
   - _Self-tests:_ `test:promote-deploy`, `test:pin-staging`, `test:deploy-verify`,
     `test:production-alerts`.

## Proposed decisions

### D1 — Separate merge protection from the Kit (Rulesets + standalone receipt check)

Custom merge-queue emulation (`15,327` LOC) exists primarily because GitHub Free private
repositories lack Rulesets and native Auto-merge. Even with that machinery, a repository writer can
bypass `merge-on-green` on GitHub Free private because it is process-enforced rather than
server-enforced.

The proposed target replaces that machinery with:

1. **Server-enforced GitHub Rulesets** (GitHub Team on private orgs; free on public
   `go-silex/unkillable-kit`) blocking direct push, force-push and branch deletion on `main` and
   requiring green status checks (`CI`, `Secret scan`, and `Product CI` where applicable).
2. **Native GitHub Auto-merge** (`landing.mode: native` in `.dev/stack.yml`), plus a minimal
   Dependabot auto-merge trigger relying on `CI` (`zero-edit`, `lock-provenance`,
   `release-age-excludes`) rather than the `merge-gate` transport engine.
3. **Standalone server-side exact-head receipt check (~150 LOC, outside Kit-owned paths):** GitHub
   forbids PR authors from approving their own PRs, so a solo maintainer or an agent pushing under
   the maintainer's account cannot use native `required_approving_review_count` alone to enforce an
   independent review receipt. A small standalone status check (configured as a required Ruleset
   check outside Kit-owned Product paths) verifies that a valid `kit-head-authorization:v1` receipt
   exists for the exact current PR head SHA and fails closed on head movement, expiry or revocation.

### D2 — Contributor fast path on local pre-push

Once server-enforced Rulesets protect `main` (Step 1), local Git hooks shift from reproducing the
entire monorepo gate on every push to a fast, high-signal contributor loop:

- **Pre-commit (unchanged, <3 s):** staged Biome check (read-only) + staged TruffleHog secret scan.
- **Pre-push fast path (target ~20–35 s vs `195–239 s` baseline):**
  1. `deny-upstream.sh` (non-skippable product safety guard, ~10 ms).
  2. `trufflehog.sh` two-pass secret scan (`--only-verified` + custom `sk_` detector, ~2.5 s).
  3. Biome lint on touched files.
  4. Targeted `typecheck` and Vitest tests scoped strictly to touched workspaces (falling back
     fail-closed to broader checks when base refs cannot be resolved or root configs/lockfiles
     change).
- **Full gate authority:** `bun run validate:full` stays available on demand locally and is
  **enforced unconditionally by CI (`ci.yml`) + Ruleset required checks before merge**. This amends
  `ADR-0024` D7 and `docs/kit/testing/ops-model.md` only when Step 2 lands.

### D3 — Surgical split of documentation and code-hygiene gates

- **Keep in Kit contract:** `file_length` (300-line cap, Product exemptions allowed under
  `config/product/`), `folder_size` (40-file cap), `debt:check` (structured `DEBT:<slug>` on
  suppressions) and broken internal Markdown link checking. Together these run in `<0.5 s` and
  prevent AI-generated monoliths and silent lint/type suppressions.
- **Move out of Product contract (Kit maintainer tooling / retire):** retire the 400-byte Markdown
  line-length and 60 KB file-size ratchet (`config/kit/doc-hygiene-baseline.json`), scope
  `check-qualified-refs.ts` and `check-adr-frontmatter.ts` to the Kit repository only, and decouple
  `release-prepare.ts --check-changelog` from `doc:check` unless a repository opts into
  `release-prepare`.

### D4 — Remove Tooling lane from Product inheritance and simplify Kit self-tests

Product repositories do not edit `scripts/kit/`. Running Kit script self-tests on Product PRs — and
maintaining `select-tooling`, `root-gate-tooling-scope`, shard weight tables (`toolingSeconds`) and
4-shard Product `outer-proof` to contain their cost — leaks Kit internal complexity into consumers.

- Product CI runs **Root Core + Coverage** (`validate:full`) and `Product CI` only — zero
  `validate:tooling` shards.
- Kit CI keeps full self-test coverage plus synthetic Product verification of the **Root Core +
  Coverage contract** (`ADR-0024`, `ADR-0027`), while progressively migrating pure unit self-tests
  from custom subprocess runners (`scripts/kit/lib/self-test.ts`) to in-process `bun test` suites so
  Kit Tooling runs in a single fast job without manual sharding.

### D5 — Opt-in templates for release preparation and deployment promotion

`release-prepare.yml` and deployment/staging promotion workflows (`deploy-gate`, `deploy-main`,
`deploy-verify`, `staging-pin`, `production-alerts`) become documented **Optional Product
capabilities** under `docs/kit/templates/` rather than Kit-owned files enforced by
`zero-edit-zones.json`. Products that already opt in preserve their workflow; new Products opt in
explicitly only when their deployment topology uses them.

## Migration order and proof requirements

No step may weaken an active guarantee before its replacement is proven on live runs. Every step
below requires explicit proof across **four axes** before anything moves: **(1) head protection**,
**(2) permissions**, **(3) fail-closed behaviour**, and **(4) Product workflows**.

| Order | Step                                                                               | Dependency                      |
| :---: | ---------------------------------------------------------------------------------- | ------------------------------- |
| **1** | Server Rulesets + native Auto-merge + standalone ~150 LOC exact-head receipt check | Org Rulesets enabled            |
| **2** | Contributor fast path on local pre-push (`lefthook.yml`, `pre-push-validate.ts`)   | **Step 1 live**                 |
| **3** | Doc & hygiene split (D3)                                                           | Independent                     |
| **4** | Drop Product-inherited Tooling lane & migrate pure self-tests to `bun test` (D4)   | Independent (best after Step 1) |
| **5** | Move `release-prepare` & `deploy-*` / `staging-pin` to opt-in templates (D5)       | Independent                     |

### Required four-axis proofs per step

- **Step 1 (Rulesets + standalone exact-head receipt check + native Auto-merge):**
  - _Head protection:_ live Ruleset proof that direct push, force-push, delete, red check, and
    missing/stale-SHA receipt are blocked server-side, and pushing a new commit invalidates the
    prior receipt.
  - _Permissions:_ least-privilege GitHub App / workflow token scopes; no write token exposed to
    untrusted PR code.
  - _Fail-closed:_ missing, revoked or mismatched-SHA receipt fails the required check; Dependabot
    auto-merge refuses non-lockfile, cross-owner or release-age violations.
  - _Product workflows:_ `landing.mode: native` verified on Kit and Product clones with an upgrade
    runbook before removing `merge-on-green.yml` from `zero-edit-zones.json`.
- **Step 2 (Contributor fast path on pre-push):**
  - _Head protection:_ `ci.yml` still enforces the full Root gate before merge (zero checks removed
    from CI).
  - _Permissions:_ `deny-upstream.sh` and two-pass `trufflehog.sh` remain mandatory and
    non-skippable on every push.
  - _Fail-closed:_ unresolved base ref, root config edits or lockfile edits widen automatically
    instead of skipping.
  - _Product workflows:_ `test:deny-upstream`, `test:trufflehog-pin`, `test:lefthook-deletes` and
    Product pre-push fixtures pass; post-change wall-clock measured against baseline (`195–239 s`).
- **Step 3 (Doc & hygiene split — D3):**
  - _Head protection:_ `file_length`, `folder_size`, `debt:check` and broken internal link checking
    remain blocking in `validate:full`.
  - _Permissions:_ read-only local/CI scripts unchanged.
  - _Fail-closed:_ malformed `config/product/*_exemptions.txt` and broken links fail closed.
  - _Product workflows:_ Product clones pass `doc:check` without `doc-hygiene-baseline.json`,
    cross-repo `#N` rules, Kit ADR index or `release-prepare` changelog grammar.
- **Step 4 (Drop Product-inherited Tooling lane & consolidate Kit self-tests — D4):**
  - _Head protection:_ Kit PRs still prove the Root Core/Coverage contract and all Kit self-tests
    before merge.
  - _Permissions:_ `ci.yml` retains read-only scopes and no-Node join invariants.
  - _Fail-closed:_ `validate:full` (`better-auth:check`, `zero-edit`, `lock-provenance`,
    `test:coverage`) remains untouched on Product PRs; `ci-preflight` and `ci-join-no-node` remain
    fail-closed.
  - _Product workflows:_ Product upgrade drops `validate:tooling` shards cleanly without breaking
    `zero-edit` or `Product CI`; Kit Tooling wall-clock verified under budget before retiring shard
    weight tables.
- **Step 5 (Opt-in templates for `release-prepare` & `deploy-*` / `staging-pin` — D5):**
  - _Head protection:_ opted-in repositories retain exact-SHA promotion (`deploy-gate`) and live
    commit verification (`deploy-verify`).
  - _Permissions:_ deploy/release write scopes stay isolated to opted-in workflows.
  - _Fail-closed:_ omitted optional workflows leave zero dangling entries in `zero-edit-zones.json`
    or `deploy-gate:check`.
  - _Product workflows:_ opted-in Products keep parity across upgrade; `create-product` generates
    clean defaults without unused promotion workflows.

## Alternatives rejected

- **Keep `merge-on-green` as Kit-owned for GitHub Free private compatibility:** retains `15,327`
  LOC of custom merge-queue orchestration, burns private Actions minutes on repeated `workflow_run`
  wakeups, leaves `main` bypassable by any repository writer, and keeps private organizations capped
  at 20 concurrent jobs.
- **Drop server-side exact-head receipt verification entirely (`Rulesets` + manual
  `gh pr merge --match-head-commit` only):** simpler (zero code), but relies solely on operator
  discipline for solo-maintainer and agent-authored PRs because GitHub prohibits self-approval; a
  small (~150 LOC) standalone receipt check preserves server-enforced exact-SHA review verification
  without keeping the 15 kLOC merge-gate stack.
- **Drop `file_length`, `folder_size` and `debt:check` from the Kit contract:** those three checks
  cost `<0.3 s` combined and demonstrably keep application code compact and free of silent lint/TS
  suppressions; the real maintenance friction came from `doc-hygiene-baseline.json` byte ratchets
  and `check-qualified-refs`.
- **Relax local pre-push before Step 1 lands:** weakens the only full gate while `main` lacks
  server-enforced Rulesets.
- **Move code inside `go-silex/unkillable-kit#710`:** mixes architectural boundary alignment with
  high-risk delivery rewrites and violates the issue's no-code-move boundary.

## Path to acceptance

This ADR is intentionally authored as `status: proposed, normative: false` with **no follow-up
issues created yet** and **no code moved**. Promoting it to `status: accepted, normative: true` (and
closing `go-silex/unkillable-kit#710`) requires:

1. Operator approval of the inventory, classification table, standalone receipt check boundary (D1),
   contributor fast path (D2) and surgical hygiene split (D3).
2. Opening one tracked follow-up issue per migration step (Steps 1–5) carrying its four-axis proof
   requirements and referencing `go-silex/unkillable-kit#710`.
