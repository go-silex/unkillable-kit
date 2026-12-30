---
title: 'ADR-0024 — Root is the single quality gate for Product Apps'
status: accepted
normative: true
date: 2026-11-23
amended: 2026-12-19
axial: false
related:
  - docs/kit/architecture/adr/0001-primary-axis-packages-compose-apps.md
  - docs/kit/architecture/adr/0009-kit-namespace-polarity-inheritance-marker.md
  - docs/kit/architecture/adr/0023-ci-coverage-partitions.md
  - docs/kit/product-consumer-contract.md
  - docs/kit/testing/ops-model.md
  - docs/kit/templates/product-validate.example.sh
  - config/kit/zero-edit-zones.json
  - scripts/kit/root-gate-tooling-selection.ts
summary: 'Root is the single quality gate; Product CI builds deployment artifacts'
---

# ADR-0024 — Root is the single quality gate for Product Apps

These rules grant no merge, deployment or Product adoption admission; each keeps its own review, proof and authorization.
On 2026-12-08 D5's Product live-input list was amended for the optional coverage file weights
(go-silex/unkillable-kit#542).
On 2026-12-08 the operator amended D4–D6: Product pushes to `main` and `staging`
carry a light Core proof; Kit pushes, Ready pull requests and dispatch retain their existing bar
(go-silex/unkillable-kit#600).
On 2026-12-16 the operator amended this decision with D7: local Product pre-push coverage
may narrow within the workstation trust boundary; hosted merge proof remains authoritative.
On 2026-12-19 the operator amended D5: when `scripts/kit/select-tooling.ts` selects the Tooling
lane, eligible verified Product pull requests whose diff leaves lock, Dependabot, coverage/lock
config, App manifests, omissions, exceptions, symlinks, and Kit files unchanged run the
`product-compat` Tooling list across two shards (zero Tooling shards when the lane is skipped);
Kit mode and all other selected Tooling triggers retain the full recipe.
The selector file and `validate:tooling` are `kit_only` entries (go-silex/unkillable-kit#942). The Kit keeps that proof. A Product does not carry the file or the command, and a Product push still runs its own lane without them.

## Context

A Product adds its Apps under `apps/<product>-*` and inherits the Root gate unchanged ([ADR-0009](./0009-kit-namespace-polarity-inheritance-marker.md)).
Root already reaches those Apps:

- `validate:full` runs lint, `turbo typecheck`, Knip, license, file-length, folder-size and import-boundary checks across the repository, and Product App paths fall within their scope.
  `turbo typecheck` runs the `typecheck` task that each workspace declares, and Biome applies its own file exclusions.
- The Coverage bar treats a `test:coverage` script as membership and runs Vitest with coverage for each member; a Product declares its tiers and partitions in `config/product/` ([ADR-0023](./0023-ci-coverage-partitions.md)).

The consumer contract, the ops model and the Product validation template say the opposite: Root stays Kit-only, and Product CI typechecks and tests Product Apps.
Inheriting Products therefore diverge.
A Product that copies the template typechecks its Apps twice.
One Product runs its suites under Root coverage, with floors and partitions; another runs them once, unpartitioned, in Product CI, where they bound its merge latency.
No check proves that Root still covers a Product App.
A Kit change that narrowed Root to Kit workspaces would keep `ci` green while those typechecks and tests stopped running.

Every Product run also repeats the Kit's own Coverage bar.
In a Product, Kit-owned workspaces match the pinned Kit revision, which the Kit's own CI has proven, apart from time-boxed zero-edit exceptions.
Their result changes with an upgrade, an exception, a lockfile change or a root configuration change.

## Decision

### D1 — One quality producer

Root is the only quality producer for every workspace, Kit and Product.
It owns lint, typecheck, Knip, license, file-length, folder-size and import-boundary checks, and tests under coverage floors.

Product CI builds deployment artifacts, such as the SPA build and the Worker dry-run of each deployed environment, and runs checks that only the Product can express.
It repeats no Root check: no typecheck, no test run, no `zero-edit` and no `deploy-gate:check`.

The consumer contract, the ops model, the Product templates and `scripts/kit/create-product-templates.ts` state this split.

### D2 — Enrollment

A Product App is a workspace at `apps/<name>` whose `apps/<name>/` prefix is not listed in `protected_prefixes` of `config/kit/zero-edit-zones.json` ([ADR-0009](./0009-kit-namespace-polarity-inheritance-marker.md) D2).
Coverage tiers do not decide ownership.
Each Product App declares a non-empty `typecheck` script and a `test:coverage` script; the existing tier check then requires its tier in `config/product/coverage-order.txt`.
Root core inventories Product Apps from the `apps/` tree and their manifests, independently of task selection.
It fails, naming the App and the missing item, when a Product App lies outside the root workspace discovery or lacks either script.
There is no opt-out.

### D3 — Self-proof

The Kit tooling self-tests run Root against a generic Product App fixture.
Both the bare Kit and a correctly enrolled fixture App pass.
The fixture exercises real Root core typechecking and the pull-request coverage path through the plan and the join.
A type error, a failing test, a missing `typecheck` script, a missing `test:coverage` script and a missing tier each fail at the intended check, with a cause that names the App.
A missing receipt for a selected Product App fails the join.
The fixture carries no Product name and needs nothing from an inheriting Product.
A Kit change that stops Root from typechecking or testing a Product App therefore fails in the Kit before any Product inherits it.

### D4 — Pull-request coverage selection

On a pull request, the coverage selection omits Kit-owned workspaces when every path changed between the trusted base and head is Product-owned.
Product-owned paths are the Product Apps (D2), the `product` namespaced trees under `config/`, `docs/` and `scripts/`, and Product workflows under the `product-` prefix ([ADR-0009](./0009-kit-namespace-polarity-inheritance-marker.md)).
`config/product/omitted-kit-apps.json` is the exception: changing it selects the full bar.
This list does not redefine ownership.
Any other path selects the full bar: the lockfile, root manifests, root configuration, every Kit zone and any unclassified path.
Every Product workspace stays selected on every pull request.
Root validates the full bar and every declaration before it selects.
The selection uses the trusted pull-request base and head that `scripts/kit/select-tooling.ts` already binds.
Only a non-empty diff proven to contain Product-owned paths exclusively narrows the bar: an empty diff selects the full bar, and an unprovable context fails the plan.
A checkout whose base has advanced past the event selects the full bar.

A Kit upgrade selects the full bar.
Root reads `upstreamCommit` in `config/product/inheritance.json` at the trusted base and at the checkout.
Like inheritance preflight, it accepts a padded or uppercase SHA.
A different commit, a marker on one side only, or a marker that does not hold one full commit SHA counts as an upgrade.
A tree with no marker on either side is the Kit and never counts as one.
In a Product, preflight already fails a checkout whose marker is missing or unreadable, before either selector runs; in CI, those cases widen the selection only for the base marker.

A symlink in the base or checkout tree selects the full bar.
Checks read files through the filesystem, so a change to a link target does not show under the path that a check reads.

Push plans, Kit `main` included, validate the complete Coverage bar of the tree; a Kit App omitted under ADR-0027 is not part of it.
Product pushes to `main` and `staging` do not execute that bar; Kit pushes do.
The tests of a Kit-owned workspace read only Kit-owned paths; a check that must read Product paths belongs to Root core or tooling.

### D5 — Producers, join and ADR-0023

On a non-draft pull request, a coverage producer (the coverage matrix or the partition calls) is skipped before matrix expansion only when its selected list is empty.
On Product pushes to `main` and `staging`, the three coverage and Tooling producers are skipped
before runner allocation. The join requires successful plan and Core, exactly those three
skipped results and one valid current-run, current-attempt Core receipt. This is a light proof,
not coverage or Tooling evidence. Other unexpected results fail closed.
On all other events the join recomputes both selected lists from trusted context. It accepts a
skipped partition producer only when its selected partition list is empty, including on Kit pushes
and dispatch; ordinary coverage keeps its PR-only empty-selection skip. It requires Core, applicable
tooling and exactly one complete current-run receipt per selected workspace.

On a Product pull request, and on a local push proven to belong to one, the Tooling lane follows the live inputs of its self-tests.
It runs for a Kit upgrade, a symlink in either tree as in D4, a zero-edit exception covering a tooling input, any changed path outside the Product-owned paths of D4, and the Product files that self-tests read:
`coverage-order.txt`, `coverage-partitions.txt`, `coverage-file-weights.json`, the inheritance marker,
the exceptions file, the omission declaration (`config/product/omitted-kit-apps.json`) and paths named by a self-test.
A literal Product path runs the lane even when the self-test only writes a fixture there.
A Product App manifest modification runs the lane when it changes `scripts`, a `kitBetterAuth*` key,
or a `better-auth` dependency. Tooling skips unrelated manifest edits only when regular files on
both sides of the trusted diff can be parsed and the relevant values are unchanged. Additions,
deletions, renames, parsing failures and uncertain context run it.
Other Product configuration, scripts, documents and workflows do not run it. A base advanced
past the event runs it.

When the Tooling lane is selected, `root-gate` resolves one of three explicit scopes without
adding file-level routing to `scripts/kit/select-tooling.ts`. Hosted Product CI plans only the
first two (go-silex/unkillable-kit#938):

- **`product-compat` (two shards):** the compatibility subset of `validate:tooling`
  (`productCompatToolingTasks` in `scripts/kit/root-gate-product-probes.ts`), covering the three
  root tool configs (`biome.json`, `knip.ts`, `turbo.jsonc`), live App gallery previews
  (`test:gallery`), live preflight tests (`test:ci-preflight`), every `gate.assertLaunch` /
  `assertYamlDependency` live-checkout suite (`test:stack-contract`, `test:doc-hygiene`,
  `test:bun-version`), live lock/build/hook guards, and every Better Auth self-test required by
  [ADR-0027](./0027-product-omits-kit-apps.md#supporting-rules). It applies only when the
  verified merge diff (`event.base..HEAD`, plus `HEAD^1..HEAD` when the base advanced, with
  `--ignore-submodules=none`; both non-empty) changes solely eligible D4 Product-owned paths —
  excluding the inheritance marker, omission file, exceptions file, `coverage-order.txt`,
  `coverage-partitions.txt`, `coverage-file-weights.json`, `lock-policy.json`,
  `apps/*/package.json`, `.gitattributes`/`.gitmodules`, and all root configs (`biome.json`,
  `knip.ts`, `turbo.jsonc`) — has no Kit upgrade or symlink, and any carried unchanged
  `zero-edit-exceptions.json` committed as an exact regular UTF-8 blob at `pr.checkout` parses
  as strict JSON with unique paths restricted to `{biome.json, knip.ts, turbo.jsonc}`
  (`Root core` `zero-edit` remains the sole authoritative validator of exception expiry,
  history cap, and metadata).
- **`product-contract` (two shards):** `productContractToolingTasks` in the same file: every
  `product-compat` task plus `test:merge-gate` and `test:dependabot-alert-slack`, the two delivery
  suites that [ADR-0034](./0034-public-kit-contract-vs-internal-delivery-tooling.md) D4 keeps on
  Products. A hosted Product pull request fails closed to it on `bun.lock`,
  `.github/dependabot.yml`, root tool config, App manifest, `.gitattributes`/`.gitmodules`, or
  coverage/lock config edits, Kit upgrades, symlinks, omission or exception file edits,
  invalid/duplicate/out-of-scope carried exceptions, Kit path edits, empty diffs, or
  missing/unprovable context. `workflow_dispatch` runs it; pushes to `main` and `staging` plan it
  without running it.
- **`full` (four shards):** the whole `validate:tooling` recipe, which Kit mode always runs. A
  Product does not carry that `kit_only` command (go-silex/unkillable-kit#942); its pre-push hook
  runs `product-contract` plus the five opt-in capability suites (go-silex/unkillable-kit#939). In
  Product mode an event that `ci.yml` does not declare still resolves to `full`, and the hosted
  Product plan and shard guard refuse it.

The 29 Kit-only suites therefore run in Kit CI only. The five opt-in capability suites run in Kit CI
and in the outer proof, not in hosted Product CI. The outer proof's two Tooling shards run the
`product-contract` batches, then split the five opt-in suites between them and run each once in the
all-omitted checkout; a failing suite fails its shard. A Product that uses a capability runs its
suites from its own validation script
([testing operations](../../testing/ops-model.md#opt-in-capability-suites)).

Plan, shard, and join independently invoke `resolveToolingScope`, which computes scope policy
purely from exact committed Git blobs at the verified merge checkout and the event payload (no
working-tree file reads for scope policy, no wall-clock reads; `root-gate.ts` retains its normal
checkout identity and recipe loading). Both hosted Product scopes use two shards: each receipt
carries its exact task list, so a `product-compat` receipt cannot satisfy a `product-contract` join. `scripts/kit/select-tooling.ts` is not modified. For App manifests, working-tree Coverage
enrollment (`root-gate-enrollment.ts`) validates fatal UTF-8 and the 64 MiB size cap (following
an in-tree symlink while `hasSymlink` keeps the full bar), whereas committed-blob
`hasAppManifestAt` (shared by `select-tooling.ts`, Coverage, and Tooling scope) requires an exact
regular committed UTF-8 blob within 64 MiB. The scope determines the Tooling
recipe and shard count only when `select-tooling.ts` selects the Tooling lane (when Tooling is
skipped, CI schedules zero Tooling shards).

In Kit mode, changes to `docs/kit/` and the root `README.md` do not select Tooling. Root core
still runs `doc:check` and validates the executable Product CI template through
`deploy-gate:check`; zero-edit dogfood exercises a synthetic input.
The Tooling producer skips a PR without a Tooling selection and the light Product pushes described
above. The shared matrix also carries outer-proof jobs when selected.
Outside light pushes, the join accepts skipped Tooling jobs only on a pull request whose validated
plan selects neither Tooling nor the outer proof. Actions compares strings without case, so the join
validates the exact spellings of both plan outputs.

Kit CI selects the all-omitted Product outer proof on `main` pushes and dispatch, or on a pull
request touching `scripts/kit/`, `.github/workflows/`, `config/kit/zero-edit-zones.json`,
`package.json` or `bun.lock`. A verified checkout with an advanced base also runs the proof;
an unprovable pull-request context fails the plan.
Any other Kit pull request that changes more than `docs/kit/` and the root `README.md` runs only the
proof's Core shard, as a step of Root core: a Product can inherit a file whose only users are Apps it
omits, and Core rejects it there (go-silex/unkillable-kit#974). The step adds no job and 25 to 39 s
to Root core. When Tooling is not selected, Root core can then become the longest job, by about 20 s.
The whole proof adds four jobs: Core, coverage partitions and two Tooling shards.
This replaces the trigger and coverage rules of [ADR-0027 D10](./0027-product-omits-kit-apps.md#d10--kit-self-proof)
for the outer proof (go-silex/unkillable-kit#634).
The outer proof validates coverage discovery and planning, runs Core, Product coverage partitions and Tooling,
and joins exactly their current-run receipts for the synthetic checkout.
It does not execute unpartitioned Package suites: the normal Kit coverage producers and join
prove those for the source checkout in the same run.

This amends [ADR-0023](./0023-ci-coverage-partitions.md): partition declarations and the
complete bar remain validated in every plan. Selected PR and dispatch coverage retains D1–D10.
Kit pushes still execute their full plan; Product pushes validate but do not execute partitions.

### D6 — Adoption

The Kit ships D1 to D5 in one release whose notes carry the Product action.
The Product templates and `scripts/kit/create-product-templates.ts` drop the Product-side typecheck and test calls, including the MCP calls that the generator injects.
Because the inherited D2 check fails an unenrolled App, a Product adopts in its upgrade pull request.
It enrolls each Product App, with floors through `makeCoverage` and partitions under [ADR-0023](./0023-ci-coverage-partitions.md) when an App needs them, and removes the calls that D1 forbids from its copied Product validation.
One Product pilots the release and proves the 300-second budget on hosted runs before other Products adopt.
Products adopt the light push graph through the normal Kit upgrade. Hosted Product-mode push
proof is available only after such an upgrade; a Kit push remains Kit mode.

### D7 — Local pre-push Product coverage narrowing

Hosted GitHub Actions CI (`ci.yml`, `merge-on-green.yml`) remains the authoritative D4 merge
guardrail. `--local-pre-push` is refused when `GITHUB_ACTIONS=true` and cannot be combined with
plan, CI or proof options. Local narrowing changes no hosted selection, receipt or coverage floor.

Outside hosted CI, the pre-push validator passes `--local-pre-push <remote> <updatesB64>` to
`validate:full` only for a remote matching `/^[A-Za-z0-9_][A-Za-z0-9._-]*$/`, non-empty updates of at most
4096 bytes and no deletions. Root validates the full bar, Product enrollment and coverage
partitions first and still executes every other task. In a Product checkout with enrolled Product
Apps, it narrows coverage to Product Apps only if all of the following hold; otherwise it runs
the full bar and logs why:

1. The checkout is clean, including no untracked files or assume-unchanged or skip-worktree
   entries; it is neither shallow nor partial, has no grafts, replace refs or index symlinks, and its enrolled Product
   Apps match those committed at `HEAD`.
2. Each update pushes `HEAD` to a valid branch other than `main` or `staging`; deletions and
   non-branch updates are refused for narrowing.
3. Local `refs/remotes/<remote>/main` exists. Normally compare the merge-base of `main` and
   `HEAD`; when `staging` exists, also compare its merge-base. Every merge-base must be unique.
   If `main` is an ancestor of
   `staging` and the `main` merge-base is a strict ancestor of the `staging` merge-base,
   compare only the `staging` merge-base. For every non-zero remote old SHA, require its
   commit locally and compare both the old commit and its merge-base with `HEAD`.
4. Each range has a non-empty committed diff, no symlinks at either endpoint, no Kit upgrade
   and only D4 Product-owned paths: enrolled Product Apps, Product config, docs and scripts,
   and Product workflows. Kit Apps, the inheritance marker, omitted-Kit-Apps declaration and
   zero-edit exceptions file are excluded. Active or unreadable exceptions retain the full bar.
5. When the union of committed diffs across all comparison ranges touches only files inside
   enrolled Product Apps and modifies no Product App `package.json`, local coverage runs only
   the touched Product Apps and their transitive reverse dependents computed from the committed
   `HEAD` Product App manifests (`dependencies`, `devDependencies`, `peerDependencies`,
   `optionalDependencies`, `bundledDependencies`, `bundleDependencies` and `imports`, including
   `workspace:`, `npm:`, `file:`, `link:` and `portal:` references), at full floors. Any non-App
   Product path, Product App `package.json` edit, root `overrides`/`resolutions` targeting a
   Product App, duplicate package name or unreadable/ambiguous manifest falls back to all enrolled
   Product Apps. Undeclared relative cross-App imports remain covered by
   full `typecheck` locally and all-Product-Apps coverage in hosted CI.

This is a local workstation trust boundary, like `LEFTHOOK=0`, `--no-verify` and the hostile
environment boundary in [testing](../../testing.md): local tracking refs, Git config and
workstation transport and attributes are trusted. Selection performs no process forensics,
SSH or HTTPS inspection, `gh api` or `git ls-remote` network calls. Hosted CI and
`merge-on-green` enforce D4 parity, fork rules and GitHub merge-commit proofs before merge.

## Consequences

- **Latency:** Product suites run in parallel Root coverage jobs and parts under the 300-second budget, instead of one sequential Product CI job.
  A suite that cannot meet the budget in four parts must get faster; this decision raises neither the partition cap nor the timeout.
- **Minutes:** in private Products, enrollment moves test minutes from Product CI to Root, and parts add setup time and per-job rounding.
  Pull-request selection removes Kit-owned coverage jobs from the pull requests that D4 narrows, and Tooling jobs from those that D5 does not select.
  Product pushes now retain only the plan, Core and final join.
- **Floors:** every Product App gets coverage floors, which the Product sets through `makeCoverage`.
- **Narrower proof:** a narrowed Product PR does not re-prove Kit-owned workspaces, and a
  Product push no longer supplies coverage or Tooling proof for its exact SHA. A later PR,
  including the staging-to-main promotion PR, exercises the applicable full selection.
  Direct pushes and merge-only regressions may reach deployment without that proof.
- **One topology:** the templates and the generator no longer offer a Product-side test path.
- **Upgrade:** the release requires a Product action, and an unenrolled Product App fails Root after the upgrade.

## Alternatives rejected

- Root strictly Kit-only, with Product Apps filtered out of typecheck, lint, Knip and coverage: every Product would rebuild the quality tooling, ADR-0023 Product partitions would lose their purpose, and Products that already rely on Root would lose coverage.
- The status quo: contradictory documents, two test topologies and no proof that Root covers Product Apps.
- Product typechecks kept in Product CI as a backstop: two producers for one check.
- An opt-in flag or a Product manifest for enrollment: an omission would again pass silently.
- Coverage tiers as the source of App ownership: a risk-tier edit would change enrollment and pull-request selection.
- Reusing a pull-request verdict for its push, or caching coverage results across runs: the run
  must describe the proof it actually produced rather than claim another run's proof.
- Step-level skips inside Kit coverage jobs that are always scheduled: in private repositories each skipped job still bills a rounded minute.
