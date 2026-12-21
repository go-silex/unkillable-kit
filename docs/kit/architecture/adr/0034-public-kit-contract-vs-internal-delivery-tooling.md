---
title: 'ADR-0034 — Public Kit contract vs internal delivery tooling'
status: accepted
normative: true
date: 2026-12-20
axial: false
summary: 'Separate the public Kit quality contract from internal delivery tooling and define a contributor fast path'
---

# ADR-0034 — Public Kit contract vs internal delivery tooling

Accepted under `go-silex/unkillable-kit#710`. No code, workflow, hook or zone moves there. This record replaces the retired root quality-gate ADR in prose, not via `supersedes`, because that file is gone. [ADR-0009](./0009-kit-namespace-polarity-inheritance-marker.md) and [ADR-0027](./0027-product-omits-kit-apps.md) stay binding until the amending step is proved. Request authorization is [ADR-0026](./0026-request-authorization-kit-core.md).

## Context

Shared `@kit/*` packages are the mission ([ADR-0001](./0001-primary-axis-packages-compose-apps.md)). Kit paths also hold maintainer machinery: a custom merge queue, exact-head authorization, Dependabot orchestration, tooling self-tests and full-bar local pre-push. It is process-enforced, so a writer can bypass it, and Products inherit checks that do not test their code.

## Decisions

### D1 — Rulesets plus a standalone receipt check

Replace custom merge-queue emulation with:

1. Server-enforced Rulesets on `main` (Team on private orgs; free on public `go-silex/unkillable-kit`): block direct push, force-push and deletion. Required check contexts are the ones the workflows emit: `ci` (`.github/workflows/ci.yml`), `TruffleHog` (`.github/workflows/secret-scan.yml`), and `product-validate` (`docs/kit/templates/product-ci.example.yml`, where applicable).
2. Native Auto-merge (`landing.mode: native`), plus a Dependabot auto-merge trigger that relies on `ci` (`zero-edit`, `lock-provenance`, `release-age-excludes`), not a merge-gate transport.
3. A standalone exact-head receipt check of about 150 lines, outside Kit-owned Product paths. GitHub forbids self-approval, so a solo maintainer cannot use `required_approving_review_count` alone. The check verifies a valid `kit-head-authorization:v1` receipt for the exact current head and preserves invalidation from `scripts/kit/lib/head-authorization-core.ts` and [Reviewed-head authorization](../../ci-app-setup.md#reviewed-head-authorization): head movement, revocation or withdrawal, comment edit, Dependabot target-base advance at the same SHA, and PR reopen, force-push or head-delete/restore at the same SHA. There is no time-based expiry. GitHub evaluates required checks by commit SHA, so Step 1 must also close the stale-green window when a receipt is invalidated without moving the head.

### D2 — Contributor fast path

Once Step 1 protects `main`, local hooks stop running the full monorepo gate on non-narrowed pushes.

- Pre-commit stays under 4 seconds: staged Biome, staged file-length, staged TruffleHog.
- Pre-push: deletion-only pushes skip validation lanes; `deny-upstream.sh` stays non-skippable; two-pass `trufflehog.sh`; Biome on touched files; typecheck and Vitest scoped to touched workspaces, widening fail-closed when the base ref, a root config or a lockfile cannot be resolved narrowly.
- `bun run validate:full` stays available locally and is enforced by `ci` plus Ruleset required checks before merge. This amends the local full-gate-on-push rule only when Step 2 lands.

### D3 — Doc and hygiene split

Keep in the Kit contract: `file_length` (300-line cap; Product exemptions under `config/product/`), `folder_size` (40-file cap), `debt:check` (`DEBT:<slug>` on suppressions) and broken internal Markdown links.

The doc-gate part of Step 3 is done by retirement, not relocation. `doc:check` is internal links, ADR frontmatter and qualified refs. The Markdown byte ratchet and its checker are deleted on the Kit as well. Do not treat them as surviving inventory. Scope qualified-ref and ADR-frontmatter checks to the Kit repository. Decouple `release-prepare.ts --check-changelog` from Product `doc:check` unless a repository opts into `release-prepare`.

### D4 — Product-checkout probes vs Kit self-tests

Do not drop Product-checkout proof. Remove from mandatory Product Tooling inheritance: the non-`product-compat` self-tests (Kit-only suites stay on Kit CI; Row 5 retires under Step 1; Row 6/7 stay available as opt-in under Step 5), Product Tooling shard dispatch, synthetic outer proof, Kit-only `coverage-app-proof.yml`, `e2e.yml` and its runners and commands, and shard-packing built only to contain Kit self-tests on Products. Decouple retained callers first. Preserve on live Product checkouts every probe required here and by ADR-0027, including Better Auth probes that a synthetic Kit fixture cannot prove, folded into `validate:full` or one Product-contract job, before Product `validate:tooling` shards retire.

### D5 — Opt-in release and deploy templates

`release-prepare.yml` and active `deploy-gate`, `deploy-verify`, `deploy-verify-branch`, `staging-pin` and `production-alerts` become optional templates under `docs/kit/templates/`, not zero-edit-enforced Kit files. Products that already opt in keep them. New Products opt in only when their topology uses them. Retire the no-op `deploy-main.yml` stub. Do not convert it into a template.

## Migration order

No step may weaken an active guarantee before its replacement is proven on live runs. Each step needs four axes: head protection, permissions, fail-closed behaviour, and Product workflows.

| Order | Step                                                                                                                                        | Issue                         | Dependency                      |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- | ------------------------------- |
| 1     | Server Rulesets (`ci`, `TruffleHog`, `product-validate`) + native Auto-merge + standalone ~150 LOC exact-head receipt check                 | `go-silex/unkillable-kit#881` | Org Rulesets enabled            |
| 2     | Contributor fast path on local pre-push (`lefthook.yml`, `pre-push-validate.ts`)                                                            | `go-silex/unkillable-kit#882` | Step 1 live                     |
| 3     | Doc & hygiene split (D3)                                                                                                                    | `go-silex/unkillable-kit#883` | Independent                     |
| 4     | Relocate required Product-checkout probes, drop Kit-only Tooling/`e2e.yml` from Products, and consolidate Kit self-tests to `bun test` (D4) | `go-silex/unkillable-kit#884` | Independent (best after Step 1) |
| 5     | Move `release-prepare` & active `deploy-*` / `staging-pin` to opt-in templates and retire `deploy-main.yml` (D5)                            | `go-silex/unkillable-kit#885` | Independent                     |

### Required four-axis proofs per step

**Step 1 (Rulesets + standalone exact-head receipt check + native Auto-merge).** Head protection: live proof of each required context (`ci`, `TruffleHog`, `product-validate`, receipt check) and its producer. Direct push, force-push, delete, a red check, and a missing or stale receipt are blocked. Same-SHA proof starts from an already-green receipt on head `X` and invalidates without changing `X`: (a) withdrawal or edit, (b) Dependabot `baseSha` mismatch, (c) reopen, force-push return or head-delete/restore (receipt strictly newer than the latest timeline event), plus a new head commit. Landing and auto-merge stay blocked until a replacement check completes. Permissions: least privilege; no write token on untrusted PR code. Fail-closed: missing, revoked, edited, unreadable-history or mismatched-scope receipt fails. No time-based expiry. Dependabot auto-merge refuses non-lockfile, cross-owner or release-age violations. Removing `merge-on-green.yml`, `dependabot-automerge.yml`, `dependabot-alert-slack.yml`, `pr-title.yml`, `close-linked-issues.yml` and the merge-gate / Dependabot-Slack scripts leaves zero dangling zone, `package.json` or `workflow_run` entries. The reviewed-head replacement passes `doc:check`. Product workflows: `landing.mode: native` on Kit and Product clones, with a runbook, before those workflows leave inherited paths. Guidance: [testing.md](../../ci-app-setup.md#reviewed-head-authorization).

**Step 2 (Contributor fast path on pre-push).** Head protection: `ci` still enforces the full Root gate before merge. Zero checks removed from `.github/workflows/ci.yml`. Permissions: `deny-upstream.sh`, staged pre-commit checks and two-pass `trufflehog.sh` stay mandatory and non-skippable on every non-deletion push. Fail-closed: unresolved base ref, root config edits or lockfile edits widen instead of skipping. Product workflows: `test:deny-upstream`, `test:trufflehog-pin`, `test:lefthook-deletes` and Product pre-push fixtures pass. Measure wall-clock against the 195–239 second baseline.

**Step 3 (Doc & hygiene split — D3).** Head protection: `file_length`, `folder_size`, `debt:check` and broken internal link checking remain blocking in `validate:full`. The doc-gate part is done by retirement: `doc:check` is internal links, ADR frontmatter and qualified refs. The byte ratchet is not relocated and is not surviving inventory. Permissions: read-only local and CI scripts unchanged. Fail-closed: malformed `config/product/*_exemptions.txt` and broken links fail closed. Product workflows: Product clones pass `doc:check` without the retired ratchet, cross-repo `#N` rules, the Kit ADR index or `release-prepare` changelog grammar.

**Step 4 (Relocate Product-checkout probes, drop Kit-only Tooling/`e2e.yml` & consolidate Kit self-tests — D4).** Head protection: Kit PRs still prove Root Core, Coverage, `coverage-app-proof.yml` for `apps/mcp-example`, and Kit self-tests. Live Product checkouts still run every required ADR-0027 Better Auth probe and `productCompatToolingTasks` guard in their new home, on a real Product checkout, not a synthetic fixture. Permissions: `ci.yml` stays read-only, with no-Node join invariants. Fail-closed: `validate:full` (`better-auth:check`, `zero-edit`, `lock-provenance`, `test:coverage`) and relocated probes fail on real dependency-resolution drift. Keep `scripts/kit/ci-job-budget.ts` and `scripts/kit/lib/{self-test,self-test-launch-audit}.ts` available, or decouple every retained Core, Row 4a and opt-in Row 6/7 caller first. Decouple `.github/workflows/ci.yml`, `scripts/kit/ci-preflight.test.ts`, `root-gate.ts`, `root-gate-tasks.ts`, `pre-push-validate.ts`, `root-gate-better-auth.test.ts` and opt-in `lib/deploy-gate-check.ts` from Row 4b files (`coverage-app-proof.yml`, orchestrators, `outer-proof`) and from removed commands (`validate:tooling` recipe parse, direct `validate:tooling` lane, `kit:outer-proof`) before those files or commands leave Products. `ci-preflight` and `ci-join-no-node` stay fail-closed. Product workflows: drop Product Tooling shards (37 non-`product-compat` suites; Row 6/7 stay opt-in under Step 5), `coverage-app-proof.yml`, `e2e.yml`, the 17 Row 4b files (helpers stay unless decoupled), Row 8 runners (`e2e-ci.ts`, `smoke-quickstart.ts`, `lib/{quickstart-contract,test-e2e-workflow}.ts`, `test-{e2e-ci,quickstart}.ts`) and commands (`smoke:quickstart`, `test:e2e:ci`, `test:e2e-ci-runner`, `test:e2e:design-system`) without breaking `zero-edit`, `test:ci-preflight`, `product-validate`, opt-in Row 6/7 or live Better Auth proof. Verify Kit Tooling wall-clock before retiring shard tables.

**Step 5 (Opt-in templates for `release-prepare` & active `deploy-*` / `staging-pin`, retire `deploy-main.yml` — D5).** Head protection: opted-in repos keep exact-SHA promotion (`deploy-gate`), `staging-pin`, live `deploy-verify` (including `scripts/kit/lib/deploy-verify.ts`), `release-prepare` and `production-alerts`. Permissions: write scopes stay on opted-in workflows. Fail-closed: omitted workflows, Row 6/7 boundaries (`deploy-verify.ts`, `deploy-verify-*.ts`, `deploy-gate-*.ts`, `deploy-ref-probe.ts`, `satellite-workflow-test.ts`, `lib/latest-run.ts`), decoupling `test:ci-preflight` from mandatory `staging-pin.yml`, and removing `deploy-main.yml` leave zero dangling zone, `workflow_run`, `package.json` or `deploy-gate:check` entries. Opted-in Products keep upgrade parity, including the five Row 6/7 self-tests decoupled under Step 4. `create-product` emits no unused promotion workflows or retired stubs.

## Rejected

Kit-owned merge-on-green. Receipt checks left to manual discipline. Synthetic fixtures instead of live Product Better Auth probes. Dropping `file_length`, `folder_size` or `debt:check`. Relaxing pre-push before Step 1. Moving code in `go-silex/unkillable-kit#710`.
