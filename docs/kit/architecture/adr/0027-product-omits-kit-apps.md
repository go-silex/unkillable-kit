---
title: 'ADR-0027 — Products omit unused Kit Apps by declaration'
status: accepted
normative: true
date: 2026-11-30
amended: 2026-12-04
axial: false
related:
  - AGENTS.md
  - GLOSSARY.md
  - docs/kit/architecture/adr/0001-primary-axis-packages-compose-apps.md
  - docs/kit/architecture/adr/0008-kit-schema-identity-product-compose.md
  - docs/kit/architecture/adr/0009-kit-namespace-polarity-inheritance-marker.md
  - docs/kit/architecture/adr/0012-kernel-persistence-request-context.md
  - docs/kit/architecture/adr/0022-minimal-starter-apps.md
  - docs/kit/architecture/adr/0023-ci-coverage-partitions.md
  - docs/kit/architecture/adr/0024-root-single-quality-gate.md
  - docs/kit/architecture/adr/0025-request-authorization-snapshot.md
  - docs/kit/product-consumer-contract.md
  - docs/kit/kit-schema-sync.md
  - scripts/kit/kit-upgrade.ts
supersedes_notes: >
  2026-12-04: Aligned ignored-file collision checks, the lockfile conflict exception and hosted outer-proof execution with the upgrade and CI scripts.
summary: 'Products omit unused Kit Apps by declaration; Kit SQL leaves example-api'
---

# ADR-0027 — Products omit unused Kit Apps by declaration

The operator accepted these decisions on 2026-11-30, with the recommendation of every [open point](#open-points); go-silex/unkillable-kit#336 tracks the Kit change.
The acceptance covers the decisions below only. The text under [Amendments](#amendments) applies in the tranche that makes it true, and the tranches of the [Slicing plan](#slicing-plan) carry the implementation.
It grants no merge, deployment or Product adoption admission; each keeps its own review, proof and authorization.

## Context

go-silex/unkillable-kit#336 measured one Product at Kit v0.16.0, with a pull-request run and a push run on the same head.
Each run held 24 jobs. The longest queue before a job started was 40 s on the pull request and 187 s on the push, for runs of 342 s and 457 s.
Seven of those jobs covered Kit Apps the Product does not ship: `example-web`, `example-api` (two parts and their merge), `mcp-example`, `starter-api` and `starter-web`.
On GitHub Free an organization runs at most 20 jobs at once on standard GitHub-hosted runners, and other workflows run beside the CI run on a push.
The 300-second budget counts queue time ([ops model](../../testing/ops-model.md#ci-runtime-budget)), so the queue alone can break it.

The issue proposed to skip, on a Product push, the coverage of Kit Apps whose tree matches the inherited tag.
[ADR-0024](./0024-root-single-quality-gate.md) already rejects skipping Kit-owned coverage on push, and reusing or caching coverage verdicts: the run that judges a SHA must produce its proof.
An identical tree does not give identical test inputs either: the Product's `bun.lock`, its dependency hoisting and its root configuration differ from the Kit's.

The Product carries those Kit Apps only because nothing else is allowed:

- zero-edit refuses each deleted file under a Kit App prefix, and a time-boxed exception covers one file, never an App;
- the Coverage inventory requires tier entries for all five Kit Apps, and the CI plans and the join require `apps/example-api 2`;
- Root tasks name Kit Apps: `extract-dry-run`, `zod-major`, `build:kit`, `smoke:mcp`, `openapi:check`, `env:check`, `typecheck:tooling`, `test:zod-entry-init`, `banlist`, `knip`, and Markdown links checked by `doc:check`;
- tooling self-tests copy files of `starter-api`, `mcp-example` and `example-api`, or run modules installed under them;
- `kit-upgrade` stops on the modify/delete conflict that an upstream change to a deleted file produces;
- the Product Dependabot check refuses a deleted Kit manifest, even under an exception;
- `apps/example-api/migrations` is the Kit SQL source: the schema catalog, `kit-schema-sync` and the tests of five Packages read it.

The operator decided on 2026-11-30: "on Products, we should even be able to delete the Kit examples that serve no purpose, and therefore not test them."

## Decision

### D1 — Omission replaces the skip

A Product may omit a Kit App it does not use: its tree then holds no file of that App, and its Root gate holds no proof whose subject is that App.
This replaces the skip proposed in go-silex/unkillable-kit#336.
Omission is not a skip. The promoted SHA contains no code of the omitted App, so the full proof of that SHA's tree stays complete; a skip would leave present code unproven.
The Kit keeps every App and every proof: omission exists in Product mode only ([ADR-0009](./0009-kit-namespace-polarity-inheritance-marker.md) D5).
Packages are never omitted and stay covered in every Product, under that Product's own install.
A Product without a declaration sees no change.

Omitting is not retiring. Retiring removes an App from the Kit's list for every Product ([ADR-0009](./0009-kit-namespace-polarity-inheritance-marker.md) D2); omitting removes it from one Product.

### D2 — Declaration

The Kit lists the Kit Apps a Product may omit in `omittable_apps`, a new key of `config/kit/zero-edit-zones.json`, beside the Kit App list.
Each entry names an `apps/<name>/` entry of `protected_prefixes`; any other entry fails the zones check.
In Product mode, eligibility is the inherited `omittable_apps`: zero-edit refuses an exception that changes it, so a Product cannot grant itself eligibility.
Tranche 1 lists `example-web`, `mcp-example`, `starter-api` and `starter-web`; tranche 2 adds `example-api` once the Kit SQL has left it (D9).
An App joins the list only once the D10 fixtures and outer proof pass with it omitted.

A Product declares its omissions in the Product-owned `config/product/omitted-kit-apps.json`:

```json
{ "version": 1, "apps": ["example-web", "mcp-example", "starter-api", "starter-web"] }
```

`apps` is a non-empty array of distinct Kit App names, spelled exactly as in the roster, in any order; no other key is allowed.
The declaration is a regular file of strict JSON without duplicate keys, never a symbolic link.
Deleting it is the only way to omit nothing.
It carries no expiry and no exception metadata: it is a supported configuration, not a deviation, and the Product's Git history records it.

### D3 — One loader, fail-closed

`scripts/kit/lib/kit-apps.ts` becomes the only parser of the Kit App roster and of the declaration.
Root enrollment, the migration contract, zero-edit and the Dependabot generator stop parsing `protected_prefixes` themselves.
For a checkout, its interface returns the Kit Apps, the omittable ones, the omitted ones and the carried ones, after validating the declaration against the tree.
It takes the Kit or Product classification from `scripts/kit/resolve-tree-identity.ts`, which holds no omission policy.
Ownership consumers, such as zero-edit and the migration registers, use the full roster; consumers of App-specific proofs use the carried roster.
No consumer branches on whether a directory exists.
The loader uses Git and built-in modules only, so every Root entrypoint validates the checked-out SHA before its first task without an install: local, plans, Core, shards, parts, merges and the join.
Standalone tools that read it, such as `zero-edit`, `kit-upgrade` and the Dependabot generator, validate it themselves.

An omitted App is present when Git tracks or stages a path at `apps/<name>` or below; tracked paths always count.
On disk, any file or symbolic link at or below `apps/<name>` counts as well, ignored or not, with one exception.
Ignored content under the dependency and build-output directories that the loader names, such as `node_modules`, `dist`, `.turbo`, `.wrangler` and `coverage`, is neither counted nor removed, and neither are ordinary directories that hold only such content.
A symbolic link at the App root, or in place of one of those directories, counts.
A manifest or source file left under the App root therefore counts even when ignored, because workspace discovery reads the disk.
Discovery of Wrangler configurations and migration journals never enters an omitted prefix, so leftovers there supply neither.

| Case                                                                                                                                             | Result                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------- |
| No declaration                                                                                                                                   | Nothing omitted; behavior unchanged                              |
| Declaration in Kit mode                                                                                                                          | Fails                                                            |
| Not a regular file, invalid JSON or duplicate key, `version` other than `1`, unknown key, empty `apps`, non-string, duplicate or misspelled name | Fails                                                            |
| Entry that is not a Kit App                                                                                                                      | Fails: unknown Kit App                                           |
| Kit App absent from the inherited `omittable_apps`                                                                                               | Fails: not omittable                                             |
| Omitted App that is present                                                                                                                      | Fails: declared omitted but present                              |
| Carried Kit App whose manifest is absent                                                                                                         | Fails: undeclared omission, besides zero-edit's per-file refusal |
| A remaining workspace depends on an omitted App's package                                                                                        | Fails                                                            |
| Product coverage tier, partition or zero-edit exception under an omitted App                                                                     | Fails                                                            |
| `example-api` omitted while the Product declares no partition (tranche 2)                                                                        | Fails (D5)                                                       |

Each failure names the App and the rule.
A deletion never passes by accident: undeclared, it fails; declared, it went through the Product's own reviewed commit.

### D4 — Zero-edit

In Product mode, a path under an omitted App's prefix that differs from the inherited commit only by its deletion is accepted.
Any other change under that prefix, whether an added, modified or untracked file, fails as declared omitted but present.
Every carried Kit App stays protected as today: an undeclared deletion stays `FORBIDDEN`, and an exception still covers one file, never an App.
The Product Dependabot check that refuses a changed or deleted Kit manifest accepts the deletion of an omitted App's manifest, and nothing else ([open point 3](#open-points)).

### D5 — Coverage

The Coverage bar of a Product with omissions is its discovered bar without the omitted Apps.
Workspace discovery stays on disk; D3 guarantees that an omitted App leaves no manifest there.
`scripts/kit/test-coverage.ts` drops the built-in tiers and Kit partition declarations of omitted Apps before it validates the inventory.
An omitted App is therefore neither stale nor selected, and a carried Kit App stays required.
Both CI plans and the join compute the bar from the same loader result; a receipt for an omitted App is an extra receipt and fails the join.
Push plans still hold the complete bar of the tree ([ADR-0024](./0024-root-single-quality-gate.md) D4), and an omitted App is not part of that tree.
On a pull request, a change to the declaration selects the full bar and the Tooling lane, as a change to the inheritance marker does.
The App paths deleted or restored with it select them anyway, as Kit-owned paths.

`apps/example-api 2` stays the Kit self-proof of [ADR-0023](./0023-ci-coverage-partitions.md) D10 in every tree that carries `example-api`: the Kit always, and every Product until tranche 2.
From tranche 2, a Product that omits `example-api` holds no Kit partition declaration, and its parts plan and join require exactly its own declarations.
A push still requires a non-empty partition plan (ADR-0023 D8), so such a Product declares at least one partition of its own ([open point 6](#open-points)).

### D6 — Root tasks in Product mode

A Root task skips work only when its subject is an omitted App: its build, runtime smoke, generated document, environment contract or composition proof, or a Kit-owned link, scope or count that points inside it.
A proof whose subject is a Package, a Product App, the install or the lock keeps running; an input it took from an omitted App is re-sourced, never skipped.
Each conditioned task prints the omitted App whose proof it skips.

| Task                  | Tranche 1: `example-web`, `mcp-example`, starters                                                                                                                              | Tranche 2: `example-api`                                                                                        |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| `zod-major`           | Reads carried manifests only                                                                                                                                                   | Same                                                                                                            |
| `extract-dry-run`     | Tree sanity requires carried App manifests only; omitted Apps' composition proofs and the Package orphan scan skipped; starter schema check runs when `starter-api` is carried | Compose proof re-sourced to a temporary App with the same Packages and catalog SQL                              |
| `build:kit`           | Filters name carried Apps only; with none, Turbo is not invoked                                                                                                                | Same                                                                                                            |
| `smoke:mcp`           | Skipped when `mcp-example` is omitted                                                                                                                                          | —                                                                                                               |
| `doc:check`           | Kit-owned links into an omitted App resolve against the inherited commit; Product links are checked as today                                                                   | Same                                                                                                            |
| `banlist`             | Per-App scopes follow carried Apps                                                                                                                                             | Same                                                                                                            |
| `knip`                | Workspace overrides follow carried Apps                                                                                                                                        | Root entries importing `example-api` follow it                                                                  |
| `debt:check`          | Counts an omitted App's markers at the inherited commit, so omission moves no Kit ceiling                                                                                      | Same                                                                                                            |
| `openapi:check`       | —                                                                                                                                                                              | Skipped when `example-api` is omitted                                                                           |
| `env:check`           | —                                                                                                                                                                              | `example-api` schema and `.dev.vars.example` checks skipped; root `.env.example` keys and secret scan still run |
| `typecheck:tooling`   | Unchanged: its globs skip absent files                                                                                                                                         | Every Root script stays in the program without static `example-api` imports; tooling owns its Worker types      |
| `test:zod-entry-init` | —                                                                                                                                                                              | Wrangler and Zod come from declared providers in the frozen install, never from `example-api`                   |

The orphan scan asks whether some App mentions each Package: a property of the Kit's Package set against the Kit's Apps, which the Kit proves on every push.
A Product composes a subset of Packages, so with omissions the scan has no Product meaning.
`smoke:mcp` never proved a Product's own MCP App, and `@kit/mcp` keeps its coverage.
In tranche 2, `check-env-sync.ts` and `gen-openapi.ts` lose their static imports of `example-api`: App-only code moves into that App's own checked project or loads only when the App is carried, and `tsconfig-orphans:check` stays unchanged.

Every other `validate:full` task is unchanged: it has no presence requirement, discovers workspaces, or already handles Product mode.
This includes `lint`, `typecheck`, `typecheck:reference`, `ts-major`, `import-boundary`, `tsconfig-orphans:check` and the lock checks ([open point 4](#open-points)); `migrations-contract:check` follows D9.
`wrangler-migrations:check` keeps validating every remaining Wrangler configuration, and the Kit still requires at least one.
From tranche 2, a Product passes with none only when every Kit App that ships a Wrangler configuration at the inherited commit is omitted.
`better-auth:check` keeps inventorying the Product's own Better Auth compositions ([ADR-0025](./0025-request-authorization-snapshot.md) D4), so omitting both API Apps cannot empty its proof for a Product that mounts Better Auth.

### D7 — Tooling self-tests

A self-test that runs in a Product ([ADR-0024](./0024-root-single-quality-gate.md) D5) reads no file of an omittable App and runs no module installed under one.
Fixture sources come from the inherited commit or from synthetic fixtures.
Installed tools and modules come from locked dependencies that the root manifest or a Package declares, never an omittable App.
Tranche 1 declares Wrangler in the root manifest, at the range the Kit Worker Apps use, as the tooling Wrangler.
No self-test is skipped because of an omission.

| Self-test                                  | Omittable input today                                                                                           | Change                                                                                                                                                    |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `test:root-gate-better-auth:*`             | `starter-api` migrations; modules linked from `starter-api`                                                     | Tranche 1: SQL synced from the catalog's current `source_root` into a temporary App; modules from declared providers ([open point 2](#open-points))       |
| `test:create-product-preflight`            | `mcp-example` sources and the modules linked from it                                                            | Tranche 1: sources from the inherited commit, which its preflight part already checks out; modules from declared providers ([open point 1](#open-points)) |
| `test:cf-builds`                           | Wrangler installed under `example-api`, with a root fallback                                                    | Tranche 1: the tooling Wrangler                                                                                                                           |
| `test:kit-schema-sync`                     | `example-api` SQL, a refusal target derived from the SQL directory, `example-web` and `mcp-example` directories | Tranche 0: SQL from the source, and every refusal case on fixture directories                                                                             |
| `test:root-gate`, `test:product-root-gate` | `example-api` modules                                                                                           | Tranche 2: modules from declared providers                                                                                                                |

`scripts/kit/select-tooling.ts` adds the declaration to the Product files that run the Tooling lane.

### D8 — `kit-upgrade`

Before merging, `kit-upgrade` validates the declaration against the incoming tip's zones file.
An entry that the tip still lists as a Kit App, but no longer as omittable, stops the upgrade before the merge.
The Product then restores that App from the inherited commit and drops the entry in its own commit, and upgrades after that.
An entry naming an App that the tip retires is removed from the declaration in the merge commit, together with the marker update, and reported; an emptied declaration is deleted.

Before merging, `kit-upgrade` previews the merge when ignored content is present and stops if a merged path would overwrite it. It then runs `git merge --no-ff --no-commit --no-overwrite-ignore <tip>`.
It prunes only when `MERGE_HEAD` names that tip; if Git opened no merge, it stops as today.
Pruning removes the tracked and conflicted entries under omitted prefixes from the index and the worktree, and leaves ignored content in place.
A modify/delete or add conflict there resolves to the deletion, and a file the tip adds there is not kept.
With a declaration, `kit-upgrade` merges without rename detection, so a Product's own copy of an omitted App never receives that App's upstream edits; a Kit rename that crosses an omitted prefix, into it or out of it, stops the upgrade.
If unmerged paths remain elsewhere, it stops for manual resolution with the omitted prefixes already pruned. If `bun.lock` is the only remaining conflict and the Product has an omission declaration, it first attempts the automatic resolution in [open point 4](#open-points).
The other steps are unchanged and omission-aware: `LICENSE` restore, marker, frozen install, `lock-ranges:check`, commit, Dependabot refresh and the final `zero-edit`.
`--check` reports pending upstream changes under omitted prefixes as pruned on merge.
A manual upgrade that keeps a pruned file fails the final zero-edit and the loader as declared omitted but present.
A Kit App that the tip adds is carried until the Product declares it.

### D9 — Kit SQL leaves `example-api` (tranche 0)

The Kit SQL source moves to `packages/db/kit-schema/`.
Every catalogued file is copied there byte for byte under its current name, and the catalog's `source_root` names that directory, so every module `id` and `kitSha256` stays the same ([ADR-0008](./0008-kit-schema-identity-product-compose.md) D2).
The directory is a source, never a journal: it is not named `migrations`, and `wrangler-migrations:check` keeps refusing any Wrangler `migrations_dir` under `packages/`.
It is Package data outside the three namespaced trees of [ADR-0009](./0009-kit-namespace-polarity-inheritance-marker.md) D1, and `packages/` is already Kit-owned.
`@kit/db` exposes the directory to Package tests, which stop reading `apps/`.

Why `packages/db`:

- a Package never depends on an App (GLOSSARY, [ADR-0001](./0001-primary-axis-packages-compose-apps.md)), yet tests of `@kit/auth`, `@kit/flows`, `@kit/mcp`, `@kit/notifications` and `@kit/tasks` read the App today;
- `@kit/db` is the persistence kernel ([ADR-0012](./0012-kernel-persistence-request-context.md)) and already a dependency of those Packages, as a development dependency for `@kit/mcp`;
- the source then ships with the Packages, which no Product omits and extraction keeps;
- one directory keeps the single catalog `source_root` of ADR-0008.

`apps/example-api/migrations` stays that App's Wrangler journal, which the showcase production D1 applies before each deployment; no applied file is renamed or rewritten.
Its catalogued files stay byte-identical to the source, and a Kit-mode check refuses a divergent copy; a later Kit module is written in the source and copied into the journal.
Product copies keep their `kit-source:` header naming the old path: sync reads it as provenance, so no Product file is rewritten, and `--check` on a Product synced before the move exits 0.
Wrangler is not retargeted ([ADR-0012](./0012-kernel-persistence-request-context.md) D1).

`migrations-contract:check` judges the source as its own required chain in every tree, Kit and Product alike, because no Product omits it; it never exempts the source as a catalog copy of itself.
A catalogued module keeps the grandfather pin and the `released=` evidence it has today: both stay bound to its bytes and are evaluated at the journal path that first applied it, so the move changes no verdict.
Kit mode judges release evidence against the applying Kit journal and the Kit's deployment history.
Product mode replays the source chain and verifies the inherited bytes and markers; as for a Kit App journal today, it does not judge a Kit release against the Product's deployment refs.
A new Kit contract is judged on the journal that applies it, which is `example-api`'s in the Kit.
Tranche 0 proves that the current catalog, including `0015` (grandfathered) and `0019` (released), passes unchanged in the Kit and in a Product fixture without `example-api`.

A Kit check refuses a literal path into a Kit App in Package source and test code, so a Package test cannot quietly start reading an omittable App again.
Tranche 0 makes the existing mock-only App paths in Package tests synthetic.
A path built at runtime escapes that check; it then fails loudly in a Product that omits the App.

### D10 — Kit self-proof

The Kit tooling self-tests run Root in Product mode against a test allowlist, as [ADR-0024](./0024-root-single-quality-gate.md) D3 does for a Product App.
One fixture per omittable App omits that App alone, and one omits them all; each passes the inventory, both plans and the join, which proves selection, not execution.
Each conditioned task names the App it skips, and each failing case of D3 fails at the loader in the no-install join fixture, naming the App and the rule.
A fixture with a Wrangler configuration left under an omitted prefix proves that discovery ignores it; from tranche 2, a web-only Product fixture that omits every Kit App proves the zero-configuration rule of D6.
The Kit-only outer proof runs Core, Coverage of every retained workspace, Packages included, and the Product Tooling lane against the all-omitted checkout, then joins their real receipts. Locally it uses one checkout and frozen install.
When hosted Kit CI selects the Tooling lane, each proof shard reconstructs the same checkout and performs a frozen install; the join reconstructs the checkout without installing dependencies.
The outer proof is not part of the recipe it runs, so the Tooling lane never runs itself.
Before the allowlist names any App, a complete hosted Kit run that includes the outer proof is recorded and meets the 300-second CI budget.
A `kit-upgrade` self-test proves that an upstream change to an omitted App, one modified and one added file, is pruned without manual resolution.
It also proves that an unopened merge, an ignored-file collision, a rename across an omitted prefix and a conflict elsewhere stop, that the ignored file stays unchanged, and that a retired App's entry leaves the declaration.
The outer proof catches dependencies that the all-omitted checkout exercises; a gate that branches on which Apps are carried also needs a targeted mixed-omission test.

## Amendments

Proposed text, applied on acceptance in the tranche that makes it true.

- **[ADR-0008](./0008-kit-schema-identity-product-compose.md), tranche 0.**
  D3: the `apps/example-api/migrations/*` row becomes "**Dogfood Wrangler journal**: catalogued files byte-identical to the source; not the hash source", and a row `packages/db/kit-schema/*` reads "**Kit SQL source**: sync hashes these bytes; never a Wrangler `migrations_dir`".
  Anti-patterns: "catalogued hashes come from example-api" becomes "catalogued hashes come from `packages/db/kit-schema`".
  Non-goals: "Moving applied SSoT into `packages/*/migrations` (later ADR)" becomes "Moving the applied journal: `example-api` keeps it, and ADR-0027 moved only the hash source".
- **[ADR-0012](./0012-kernel-persistence-request-context.md), tranche 0.**
  Scope: "The catalog identifies kit SQL by module ID and hash; the example API journal supplies its applied bytes." becomes "The catalog identifies Kit SQL by module ID and hash; `@kit/db` holds the source bytes, and the Example API applies identical journal copies."
  Option C, Cons: "the dogfood journal remains the source and Wrangler apply path until a separately decided retarget" becomes "the dogfood journal remains the Wrangler apply path; ADR-0027 moved the source".
  D1: "Its current kit SQL source is the applied `apps/example-api/migrations/*` journal, which Wrangler also uses." becomes "Its Kit SQL source is `packages/db/kit-schema/*` (ADR-0027 D9); the `example-api` journal that Wrangler applies keeps byte-identical copies."
- **[Kit schema sync](../../kit-schema-sync.md), tranche 0.**
  "Sync hashes its `source_root` (today `apps/example-api/migrations/*`, Wrangler's apply path, not a clone template)." becomes "Sync hashes its `source_root`, `packages/db/kit-schema/*`, which no Wrangler configuration applies; the `example-api` journal holds byte-identical copies."
- **[ADR-0009](./0009-kit-namespace-polarity-inheritance-marker.md).**
  Tranche 0, D1 gains: "Kit SQL source bytes are Package data in `packages/db/kit-schema/` (ADR-0027 D9), outside these three trees."
  Tranche 1, D2 gains, after the Kit apps bullet: "A Product may omit a Kit App that `omittable_apps` names by declaring it in `config/product/omitted-kit-apps.json` (ADR-0027).
  Zero-edit then accepts only the deletion of inherited paths under that prefix, and the loader enforces ADR-0027 D3 for leftovers on disk; an undeclared deletion stays forbidden.
  Omitting removes an App from one Product; retiring removes it from the Kit list for every Product."
  Tranche 1, D7 gains: "Omission: `omittable_apps` in the zones file; declaration `config/product/omitted-kit-apps.json`."
- **[ADR-0022](./0022-minimal-starter-apps.md) decision 6, tranche 1.**
  "Both starters participate in the root gate with their own coverage floors." becomes "Both starters participate, with their own coverage floors, in the Kit's root gate and in that of every Product that carries them; a Product may omit either (ADR-0027)."
- **[ADR-0024](./0024-root-single-quality-gate.md).**
  Tranche 1, D4 gains, after the list of Product-owned paths: "`config/product/omitted-kit-apps.json` is the exception: changing it selects the full bar."
  Tranche 1, D4: "always hold the complete Coverage bar" becomes "always hold the complete Coverage bar of the tree; a Kit App omitted under ADR-0027 is not part of it".
  Tranche 1, D5: the omission declaration joins the Product files that self-tests read.
  Tranche 1, Alternatives rejected, after "Skipping Kit-owned coverage on push as well": "Omitting a Kit App (ADR-0027) is not a skip: the promoted SHA holds no code of it."
  Tranche 2, D5: "`apps/example-api 2` stays declared and is validated on every run. On a pull request it executes only when Kit-owned workspaces are selected; every push and every local run still exercises it." becomes:
  "Where `example-api` is carried, `apps/example-api 2` stays declared and is validated on every run; on a pull request it executes only when Kit-owned workspaces are selected, and every push and every local run still exercises it.
  A Product that omits `example-api` validates its own partition declarations instead; a push still requires a non-empty partition plan and exact current-run receipts."
- **[ADR-0023](./0023-ci-coverage-partitions.md), tranche 2.**
  D1: "The Kit permanently declares `apps/example-api 2` (D10). Every run validates that declaration;" becomes "Every tree that carries `example-api` declares `apps/example-api 2` (D10), and every run of it validates that declaration;".
  D6: "refuses declarations without the Kit `apps/example-api 2` one (D10)" gains "in a tree that carries `example-api`".
  D8: "the Kit declaration remains mandatory" becomes "the Kit declaration remains mandatory where `example-api` is carried, and a Product that omits it declares at least one partition of its own".
  D10: "The Kit declaration `apps/example-api 2` is required even on pull requests that do not select Kit-owned workspaces: the parts plan and the join refuse declarations without it, so removing it requires amending this decision." becomes:
  "Every tree that carries `example-api` requires the Kit declaration `apps/example-api 2`, even on pull requests that do not select Kit-owned workspaces: the parts plan and the join refuse declarations without it.
  A Product that omits `example-api` under ADR-0027 declares at least one partition of its own instead; removing the declaration any other way requires amending this decision."
- **[Consumer contract](../../product-consumer-contract.md), tranche 1.**
  Kit apps zone: "Leave green; do not product-brand." becomes "Leave green and do not product-brand, or omit one that `omittable_apps` names."
  A new section, _Omitting Kit Apps_: "List the Kit Apps you do not use in `config/product/omitted-kit-apps.json` and delete their directories in the same commit.
  Root then holds no proof whose subject is those Apps; Packages stay covered. `kit-upgrade` prunes upstream changes to them.
  To carry one again, restore it from the inherited commit and drop its entry in one commit."
  _Pulling kit upgrades_, step 2, gains: "prune the omitted Kit Apps".
  Kit-zone conflicts gain: "For a declared omitted Kit App, follow the omission recovery rule above instead of restoring the Kit version."
  Manual resolution: "After a conflict, stage resolutions, set the inheritance marker to the merged tip, run the remaining lines by hand." becomes:
  "After a conflict, resolve by hand any rename that crosses an omitted Kit App's prefix, without discarding a Product edit.
  Then remove only the tracked or conflicted entries under omitted prefixes, leaving ignored files in place, and drop the entries of retired Apps from `config/product/omitted-kit-apps.json`.
  Stage resolutions, set the inheritance marker to the merged tip, and run the remaining lines by hand; the declaration change and the marker update land in the same merge commit."
- **GLOSSARY, tranche 1**, under _Composition_:
  "**Kit App**: an App the Kit owns, an Example App or a starter. A Product carries it unchanged or omits it. _Avoid_: template."
  "**Omitted Kit App**: a Kit App that a Product has declared it does not carry. The Product holds none of its files and none of its proofs; the Kit still proves it. _Avoid_: retired, removed, skipped."

[ADR-0001](./0001-primary-axis-packages-compose-apps.md) is not amended ([open point 5](#open-points)).

## Open points

The operator decided every point on acceptance, 2026-11-30, as recommended; a decision that names a tranche applies in that tranche.

1. **Scaffolder, tranche 1.**
   `create-product` checks the `starter-api` and `starter-web` manifests and copies `mcp-example` sources for an MCP scaffold; its self-test copies `mcp-example` sources and links its installed modules.
   _Decided on acceptance, 2026-11-30:_ the self-tests read sources from the inherited commit, which the preflight self-test already checks out, and modules from declared providers, so they keep running in every Product.
   `create-product` itself already refuses a checkout that holds the inheritance marker, so an omission never reaches it.
2. **Better Auth self-test, tranche 1.**
   The four `test:root-gate-better-auth:*` groups copy `starter-api` migrations and link the `@kit`, Better Auth and Wrangler modules installed under `starter-api`.
   _Decided on acceptance, 2026-11-30:_ sync `core,audit` from the catalog's current `source_root` into a temporary App, link Better Auth from a Package that depends on it and use the tooling Wrangler.
   Never skip it: [ADR-0025](./0025-request-authorization-snapshot.md) D4 proves the version that the Product's lock resolves.
   Reading the current `source_root` keeps tranche 1 independent of tranche 0.
3. **Product Dependabot, tranche 1.**
   The check refuses any changed or deleted Kit manifest, and the renderer builds its ignore list from the Kit workspace manifests.
   _Decided on acceptance, 2026-11-30:_ accept the deletion of an omitted App's manifest only, while an edited or replaced manifest still fails.
   Read omitted Apps' registry names from the inherited commit, so the Kit-owned ignore list does not shrink with an omission.
   A spike at the start of tranche 1 decides whether the unchanged inherited root scan stays valid with lock rows for absent workspaces; if not, an omission requires the rendered scan.
4. **`bun.lock` rows for absent workspaces, tranche 1.**
   The lock keeps one workspace row and one link per Kit App.
   Bun's [install documentation](https://bun.com/docs/pm/cli/install) states that a frozen install skips a locked workspace whose manifest is missing, and fails if a remaining workspace depends on it.
   _Decided on acceptance, 2026-11-30:_ a Product never edits those rows for an omission.
   A spike on the pinned Bun proves a frozen install with the rows present, whether `bun install` or `bun add` in a Product drops them, and the next upgrade merge after a Kit change to an omitted workspace's dependencies.
   The tranche is done when a Product with omissions upgrades across such a change without a manual lock resolution, and `lock-ranges:check` and `lock-provenance:check` accept the result.
   The tooling Wrangler of D7 changes the root manifest and the lock in the same tranche.

   _Decided 2026-11-30 (go-silex/unkillable-kit#365):_ `kit-upgrade` resolves a `bun.lock` conflict automatically only when the Product's lock change since the merge base pruned omitted-App rows, as `bun install` does.
   Independent changes on both sides merge row by row; a real conflict on a row that is not omitted-only stays manual.
   Without Product-side pruning, the upgrade stops for manual resolution, as it does without a declaration.
5. **ADR-0001's "Example apps must stay non-trivial enough to force real package APIs".**
   _Decided on acceptance, 2026-11-30:_ no amendment. The sentence binds the Kit, which keeps every App and every proof; omission changes what one Product carries, not what the Kit proves.
6. **Empty partition plan on push, tranche 2.**
   Requiring a Product partition before omitting `example-api` keeps every push rule, but it adds jobs to a Product that needs no partition.
   Accepting an empty plan on push would require changing the deploy-gate loader and the push rules of [ADR-0024](./0024-root-single-quality-gate.md) D5.
   _Decided on acceptance, 2026-11-30:_ keep the requirement, and revisit only when a Product without partitions asks to omit `example-api`.
7. **`demo_items`, tranche 0.**
   The catalog's opt-in `demo` set holds `0011_demo_items.sql`, the synthetic demo table of `example-api`.
   _Decided on acceptance, 2026-11-30:_ move its bytes with the other files. Products already receive it through the catalog, it is not Product domain, and no Package code uses it.
   The table's runtime owner stays the `example-api` demo: `packages/db` holds bytes, not ownership. Retiring the `demo` set is a separate decision.

## Slicing plan

| Tranche | Scope                                                                                                                                                                                                                                | Size          | Depends on                |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------- | ------------------------- |
| 0       | D9: SQL source in `packages/db/kit-schema/`, journal check, migration contract on the source, Package tests and tooling repointed, literal-path check; ADR-0008, ADR-0009 D1, ADR-0012 and schema sync amendments; open point 7      | `size:F-full` | Acceptance                |
| 1       | D2 to D8 and D10 for `example-web`, `mcp-example`, `starter-api` and `starter-web`, single roster parser, tooling Wrangler, outer proof; open points 1 to 4; ADR-0009, ADR-0022 and ADR-0024 amendments, consumer contract, glossary | `size:F-full` | Acceptance; not tranche 0 |
| 2       | `example-api` in `omittable_apps`, its D5 to D7 rows and the zero-configuration rule; ADR-0023 and ADR-0024 D5 amendments; open point 6                                                                                              | `size:F-full` | Tranches 0 and 1          |

Tranche 1 may land in several pull requests while `omittable_apps` stays empty until the last one.
The loader refuses every declaration while that list is empty, so no Product can omit an App before every consumer handles it.
Each tranche ships in a Kit release whose notes carry the Product action.
A Product adopts in its own pull request that declares and deletes in one commit and runs the full bar.

## Consequences

- **Capacity:** a Product push sheds up to four of the seven Kit App jobs counted in go-silex/unkillable-kit#336 with tranche 1, and the three `example-api` jobs with tranche 2, minus any partition the Product adds under D5.
- **Proof:** only proofs whose subject is an omitted App leave a Product. Packages, Product Apps, the install, the lock and the Kit SQL keep their proofs under the Product's own inputs.
- **Kit maintenance:** every gate that reads a Kit App goes through the loader; the self-proof (D10) and the literal-path check (D9) hold that rule.
- **Root commands:** showcase and development commands such as `cf:showcase:*`, `db:*`, `test:e2e:ci` and `i18n:check` fail loudly in a Product that omits their App; none is a gate.
- **Upgrades:** `kit-upgrade` resolves modify/delete conflicts inside omitted prefixes without manual intervention, and a Kit App that the Kit adds arrives carried.
- **Local checkouts:** ignored dependencies and build output may stay under an omitted App's directory; any other leftover there fails the loader until the developer deletes it.
- **Restore:** carrying an App again is one commit that restores it from the inherited commit and drops its entry; it selects the full bar.
- **Unchanged:** the Kit, and every Product without a declaration.

## Alternatives rejected

- Skipping the coverage of Kit Apps whose tree matches the inherited tag, the proposal of go-silex/unkillable-kit#336: ADR-0024 rejects it, and the Product's test inputs differ.
- A zero-edit exception per deleted file: each covers one file and expires within 90 days, changes neither Coverage nor Root tasks, and the Dependabot check refuses it.
- Inferring the omission from the tree: an accidental deletion would pass in silence; the declaration makes every omission a reviewed Product commit.
- Keeping the files and skipping their proofs in Product mode: present code without its proof is the skip that ADR-0024 rejects.
- Making every Kit App omittable without a Kit list: only the Kit knows which App feeds another gate, and `example-api` cannot be omitted while it holds the Kit SQL.
- Omitting Packages: their behavior depends on the Product's install, so they stay covered.
- Moving the `example-api` journal or retargeting its Wrangler configuration: a D1 journal is identified by file name, and the showcase production D1 has applied it.
- `config/kit/kit-schema/` as the SQL source: it suits ADR-0009's data placement, but Package tests would read a repository path that extraction does not carry.
- One SQL directory per owning Package: files such as `0001_init.sql` span several owners, splitting them changes their bytes and so their module ids, and the catalog would need several roots.
- Removing the Example Apps from the Kit: they are its composition proof ([ADR-0001](./0001-primary-axis-packages-compose-apps.md), [platform direction](../platform-direction.md) D1).
