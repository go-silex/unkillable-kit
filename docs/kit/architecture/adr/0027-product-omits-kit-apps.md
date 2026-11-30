---
title: 'ADR-0027 — Products omit unused Kit Apps by declaration'
status: proposed
normative: false
date: 2026-11-30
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
summary: 'Products omit unused Kit Apps by declaration; Kit SQL leaves example-api'
---

# ADR-0027 — Products omit unused Kit Apps by declaration

Proposed on 2026-11-30 for go-silex/unkillable-kit#336; it records the operator's direction of that day.
Until the operator accepts it, this record is advisory and changes no rule: the text under [Amendments](#amendments) applies only on acceptance.
Implementation starts after acceptance and after the Product work in flight ends; the tranche issues are created then.
It grants no merge, deployment or Product adoption admission; each keeps its own review, proof and authorization.

## Context

go-silex/unkillable-kit#336 measured one Product at Kit v0.16.0, with a pull-request run and a push run on the same head.
Each run held 24 jobs. The longest queue before a job started was 40 s on the pull request and 187 s on the push, for runs of 342 s and 457 s.
Seven of those jobs covered Kit Apps the Product does not ship: `example-web`, `example-api` (two parts and their merge), `mcp-example`, `starter-api` and `starter-web`.
On GitHub Free an organization runs at most 20 jobs at once, and Product CI, Secret scan, Merge on Green and the Deploy gate start beside the CI run on a push.
The 300-second budget counts queue time ([ops model](../../testing/ops-model.md#ci-runtime-budget)), so the queue alone can break it.

The issue proposed to skip, on a Product push, the coverage of Kit Apps whose tree matches the inherited tag.
[ADR-0024](./0024-root-single-quality-gate.md) already rejects skipping Kit-owned coverage on push, and reusing or caching coverage verdicts: the run that judges a SHA must produce its proof.
An identical tree does not give identical test inputs either: the Product's `bun.lock`, its dependency hoisting and its root configuration differ from the Kit's.

Two inheriting Products inspected on 2026-11-30 deploy no Kit App and import only Packages.
They carry the five Kit Apps because nothing else is allowed:

- zero-edit refuses each deleted file under a Kit App prefix, and a time-boxed exception covers one file, never an App;
- the Coverage inventory requires the five built-in tiers, and the CI plans and the join require `apps/example-api 2`;
- Root tasks name Kit Apps: `extract-dry-run`, `zod-major`, `build:kit`, `smoke:mcp`, `openapi:check`, `env:check`, `typecheck:tooling`, `test:zod-entry-init`, `knip`, and Markdown links checked by `doc:check`;
- tooling self-tests copy or link live files of `starter-api`, `mcp-example` and `example-api`;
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
Tranche 1 lists `example-web`, `mcp-example`, `starter-api` and `starter-web`; tranche 2 adds `example-api` once the Kit SQL has left it (D9).

A Product declares its omissions in the Product-owned `config/product/omitted-kit-apps.json`:

```json
{ "version": 1, "apps": ["example-web", "mcp-example", "starter-api", "starter-web"] }
```

`apps` is a non-empty array of distinct Kit App names, in any order, and no other key is allowed.
Deleting the file is the only way to omit nothing.
The declaration carries no expiry and no exception metadata: it is a supported configuration, not a deviation, and the Product's Git history records it.

### D3 — One loader, fail-closed

`scripts/kit/lib/kit-apps.ts` owns the Kit App roster and the omission.
For a checkout, its interface returns the Kit Apps, the omittable ones, the omitted ones and the carried ones.
It first validates the declaration against the tree and against the tree identity that `scripts/kit/resolve-tree-identity.ts` resolves.
Every consumer in D4 to D8 reads that result and branches on carried or omitted, never on whether a directory exists; no consumer parses the declaration itself.
Root validates the declaration before its first task at every entrypoint: local, plans, Core, shards, parts, merges and the join.
Standalone tools that read it, such as `zero-edit`, `kit-upgrade` and the Product Dependabot generator, validate it themselves.

A path is present when it is tracked at `HEAD`, staged, or untracked and not ignored, as zero-edit already collects paths.
Ignored leftovers such as installed dependencies or build output neither count nor get removed.

| Case                                                                                               | Result                                                           |
| -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| No declaration                                                                                     | Nothing omitted; behavior unchanged                              |
| Declaration in Kit mode                                                                            | Fails                                                            |
| Not UTF-8 JSON, `version` other than `1`, unknown key, empty `apps`, non-string or duplicate entry | Fails                                                            |
| Entry that is not a Kit App                                                                        | Fails: unknown Kit App                                           |
| Kit App absent from `omittable_apps`                                                               | Fails: not omittable                                             |
| Omitted App with a present path                                                                    | Fails: declared omitted but present                              |
| Carried Kit App whose manifest is absent                                                           | Fails: undeclared omission, besides zero-edit's per-file refusal |
| A remaining workspace depends on an omitted App's package                                          | Fails                                                            |
| Product coverage tier, partition or zero-edit exception under an omitted App                       | Fails                                                            |
| `example-api` omitted while the Product declares no partition (tranche 2)                          | Fails (D5)                                                       |

Each failure names the App and the rule.
A deletion never passes by accident: undeclared, it fails; declared, it went through the Product's own reviewed commit.

### D4 — Zero-edit

In Product mode, a path under an omitted App's prefix that differs from the inherited commit only by its deletion is accepted.
Any other change under that prefix, whether an added, modified or untracked file, fails as declared omitted but present.
Every carried Kit App stays protected as today: an undeclared deletion stays `FORBIDDEN`, and an exception still covers one file, never an App.
The Product Dependabot check that refuses a changed or deleted Kit manifest accepts the deletion of an omitted App's manifest, and nothing else ([open point 3](#open-points)).

### D5 — Coverage

The Coverage bar of a Product with omissions is its discovered bar without the omitted Apps.
`scripts/kit/test-coverage.ts` drops the built-in tiers and Kit partition declarations of omitted Apps before it validates the inventory.
An omitted App is therefore neither stale nor selected, and a carried Kit App stays required.
Both CI plans and the join compute the bar from the same loader result; a receipt for an omitted App is an extra receipt and fails the join.
Push plans still hold the complete bar of the tree ([ADR-0024](./0024-root-single-quality-gate.md) D4), and an omitted App is not part of that tree.
On a pull request, a change to the declaration selects the full bar and the Tooling lane, as a change to the inheritance marker does.
The App paths deleted or restored with it select them anyway, as Kit-owned paths.

`apps/example-api 2` stays the Kit self-proof of [ADR-0023](./0023-ci-coverage-partitions.md) D10 in every tree that carries `example-api`: the Kit always, and every Product until tranche 2.
From tranche 2, a Product that omits `example-api` holds no Kit partition declaration, and its parts plan and join require exactly its own declarations.
ADR-0023 D8 keeps the partition plan non-empty on push, so such a Product declares at least one partition of its own ([open point 6](#open-points)).

### D6 — Root tasks in Product mode

A Root task skips work only when its subject is an omitted App: its build, runtime smoke, generated document, environment contract or composition proof, or a Kit-owned link or count that points inside it.
A proof whose subject is a Package, a Product App, the install or the lock keeps running; an input it took from an omitted App is re-sourced, never skipped.
Each conditioned task prints the omitted App whose proof it skips.

| Task                         | Tranche 1: `example-web`, `mcp-example`, starters                                                                            | Tranche 2: `example-api`                                                                            |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `zod-major`                  | Reads carried manifests only                                                                                                 | Same                                                                                                |
| `extract-dry-run`            | Skips omitted Apps' composition proofs; starter schema check runs when `starter-api` is carried; Package orphan scan skipped | Compose proof re-sourced to a temporary App with the same Packages and catalog SQL                  |
| `build:kit`                  | Filters name carried Apps only                                                                                               | Same                                                                                                |
| `smoke:mcp`                  | Skipped when `mcp-example` is omitted                                                                                        | —                                                                                                   |
| `doc:check`                  | Local links into an omitted App are not resolved; every other link is                                                        | Same                                                                                                |
| `knip`                       | Workspace overrides follow carried Apps                                                                                      | Root entries importing `example-api` follow it                                                      |
| `debt:check`                 | Counts an omitted App's markers at the inherited commit, so omission moves no Kit ceiling                                    | Same                                                                                                |
| `openapi:check`, `env:check` | —                                                                                                                            | Skipped when `example-api` is omitted                                                               |
| `typecheck:tooling`          | Unchanged: its globs skip absent files                                                                                       | `example-api` types and the scripts importing it leave the tooling program; all other tooling stays |
| `test:zod-entry-init`        | —                                                                                                                            | Probe re-sourced from an install that stays, not from `example-api`                                 |

The orphan scan asks whether some App mentions each Package: a property of the Kit's Package set against the Kit's Apps, which the Kit proves on every push.
A Product composes a subset of Packages, so with omissions the scan has no Product meaning.
`smoke:mcp` never proved a Product's own MCP App, and `@kit/mcp` keeps its coverage.

Every other `validate:full` task is unchanged: it has no presence requirement, discovers workspaces, or already handles Product mode.
This includes `lint`, `typecheck`, `typecheck:reference`, `banlist`, `ts-major`, `import-boundary`, `tsconfig-orphans:check`, `migrations-contract:check`, `wrangler-migrations:check` and the lock checks ([open point 4](#open-points)).
`better-auth:check` keeps inventorying the Product's own Better Auth compositions ([ADR-0025](./0025-request-authorization-snapshot.md) D4), so omitting both API Apps cannot empty its proof for a Product that mounts Better Auth.

### D7 — Tooling self-tests

A self-test that runs in a Product ([ADR-0024](./0024-root-single-quality-gate.md) D5) reads no live file of an omittable App: it reads fixtures, the catalog source, or the inherited commit.
No self-test is skipped because of an omission.

| Self-test                                  | Live input today                                               | Change                                                                                                                                  |
| ------------------------------------------ | -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `test:root-gate-better-auth:*`             | `starter-api` migrations and linked modules                    | Tranche 1: SQL synced from the catalog into a temporary App; modules from a Package that depends on them ([open point 2](#open-points)) |
| `test:create-product-preflight`            | `mcp-example` sources and modules                              | Tranche 1: read from the inherited commit, which its preflight part already checks out ([open point 1](#open-points))                   |
| `test:kit-schema-sync`                     | `example-api` SQL; `example-web` and `mcp-example` directories | Tranche 0: SQL from the source; tranche 1: refusal cases on fixture directories named from the roster                                   |
| `test:root-gate`, `test:product-root-gate` | `example-api` modules                                          | Tranche 2: linked from an install that stays                                                                                            |

`scripts/kit/select-tooling.ts` adds the declaration to the Product files that run the Tooling lane.

### D8 — `kit-upgrade`

Before merging, `kit-upgrade` validates the declaration against the incoming tip's zones file.
An entry that the tip no longer lists as an omittable Kit App stops the upgrade before the merge, naming the entry and its fix: restore the App from the inherited commit and drop the entry, or only drop the entry when the tip retired the App.
After `git merge --no-ff --no-commit <tip>`, whatever its exit status, it removes every path under an omitted App's prefix from the index and the worktree.
A modify/delete or add conflict there resolves to the deletion, and a file the tip adds there is not kept.
If unmerged paths remain elsewhere, it stops for manual resolution as today, with the omitted prefixes already pruned.
The other steps are unchanged and omission-aware: `LICENSE` restore, marker, frozen install, `lock-ranges:check`, commit, Dependabot refresh and the final `zero-edit`.
`--check` reports pending upstream changes under omitted prefixes as pruned on merge.
A manual upgrade that keeps a pruned file fails the final zero-edit and the loader as declared omitted but present.
A Kit App that the tip adds is carried until the Product declares it.

### D9 — Kit SQL leaves `example-api` (tranche 0)

The Kit SQL source moves to `packages/db/kit-schema/`.
Every catalogued file is copied there byte for byte under its current name, and the catalog's `source_root` names that directory, so every module `id` and `kitSha256` stays the same ([ADR-0008](./0008-kit-schema-identity-product-compose.md) D2).
The directory is a source, never a journal: it is not named `migrations`, and `wrangler-migrations:check` keeps refusing any Wrangler `migrations_dir` under `packages/`.
`@kit/db` exposes the directory to Package tests, which stop reading `apps/`.

Why `packages/db`:

- a Package never depends on an App (GLOSSARY, [ADR-0001](./0001-primary-axis-packages-compose-apps.md)), yet tests of `@kit/auth`, `@kit/flows`, `@kit/mcp`, `@kit/notifications` and `@kit/tasks` read the App today;
- `@kit/db` is the persistence kernel ([ADR-0012](./0012-kernel-persistence-request-context.md)) and already a dependency of those Packages, as a development dependency for `@kit/mcp`;
- the source then ships with the Packages, which no Product omits and extraction keeps;
- one directory keeps the single catalog `source_root` of ADR-0008.

`apps/example-api/migrations` stays that App's Wrangler journal, which the showcase production D1 applies before each deployment; no applied file is renamed or rewritten.
Its catalogued files stay byte-identical to the source, and a Kit-mode check refuses a divergent copy; a later Kit module is written in the source and copied into the journal.
`migrations-contract:check` keeps judging the source chain on its own, so the source is never exempted as a copy of itself, and the grandfather pin stays on the journal path.
Product copies keep their `kit-source:` header naming the old path: sync reads it as provenance, so no Product file is rewritten, and `--check` on a Product synced before the move exits 0.
Wrangler is not retargeted ([ADR-0012](./0012-kernel-persistence-request-context.md) D1).

A Kit check refuses a literal path into a Kit App in Package source and test code, so a Package test cannot quietly start reading an omittable App again.
A path built at runtime escapes that check; it then fails loudly in a Product that omits the App.

### D10 — Kit self-proof

The Kit tooling self-tests run Root in Product mode on a fixture that omits every omittable App, as [ADR-0024](./0024-root-single-quality-gate.md) D3 does for a Product App.
The fixture passes the inventory, both plans and the join, and each conditioned task names the App it skips.
Each failing case of D3 fails at the loader, naming the App and the rule.
A `kit-upgrade` self-test proves that an upstream change to an omitted App, one modified file and one added file, is pruned without manual resolution, and that a conflict elsewhere still stops.
A Kit change that makes a gate depend on an omittable App therefore fails in the Kit before any Product inherits it.

## Amendments

Proposed text, applied on acceptance in the tranche that makes it true.

- **[ADR-0008](./0008-kit-schema-identity-product-compose.md), tranche 0.**
  D3: the `apps/example-api/migrations/*` row becomes "**Dogfood Wrangler journal**: catalogued files byte-identical to the source; not the hash source", and a row `packages/db/kit-schema/*` reads "**Kit SQL source**: sync hashes these bytes; never a Wrangler `migrations_dir`".
  Anti-patterns: "catalogued hashes come from example-api" becomes "catalogued hashes come from `packages/db/kit-schema`".
  Non-goals: "Moving applied SSoT into `packages/*/migrations` (later ADR)" becomes "Moving the applied journal: `example-api` keeps it, and ADR-0027 moved only the hash source".
- **[ADR-0012](./0012-kernel-persistence-request-context.md) D1, tranche 0.**
  "Its current kit SQL source is the applied `apps/example-api/migrations/*` journal, which Wrangler also uses." becomes "Its Kit SQL source is `packages/db/kit-schema/*` (ADR-0027 D9); the `example-api` journal that Wrangler applies keeps byte-identical copies."
- **[ADR-0009](./0009-kit-namespace-polarity-inheritance-marker.md), tranche 1.**
  D2 gains, after the Kit apps bullet: "A Product may omit a Kit App that `omittable_apps` names by declaring it in `config/product/omitted-kit-apps.json` (ADR-0027).
  Zero-edit then requires that App's prefix to hold no file instead of the inherited bytes; an undeclared deletion stays forbidden.
  Omitting removes an App from one Product; retiring removes it from the Kit list for every Product."
  D7 gains: "Omission: `omittable_apps` in the zones file; declaration `config/product/omitted-kit-apps.json`."
- **[ADR-0022](./0022-minimal-starter-apps.md) decision 6, tranche 1.**
  "Both starters participate in the root gate with their own coverage floors." becomes "Both starters participate, with their own coverage floors, in the Kit's root gate and in that of every Product that carries them; a Product may omit either (ADR-0027)."
- **[ADR-0024](./0024-root-single-quality-gate.md), tranche 1.**
  D4 gains, after the list of Product-owned paths: "`config/product/omitted-kit-apps.json` is the exception: changing it selects the full bar."
  D4: "always hold the complete Coverage bar" becomes "always hold the complete Coverage bar of the tree; a Kit App omitted under ADR-0027 is not part of it".
  D5: the omission declaration joins the Product files that self-tests read.
  Alternatives rejected, after "Skipping Kit-owned coverage on push as well": "Omitting a Kit App (ADR-0027) is not a skip: the promoted SHA holds no code of it."
- **[ADR-0023](./0023-ci-coverage-partitions.md), tranche 2.**
  D1: "The Kit permanently declares `apps/example-api 2` (D10)." becomes "The Kit permanently declares `apps/example-api 2` (D10) for every tree that carries `example-api`."
  D6: "refuses declarations without the Kit `apps/example-api 2` one (D10)" gains "in a tree that carries `example-api`".
  D8: "the Kit declaration remains mandatory" becomes "the Kit declaration remains mandatory where `example-api` is carried, and a Product that omits it declares at least one partition of its own".
  D10 gains: "A Product that omits `example-api` under ADR-0027 carries no Kit declaration; in every other tree, removing it still requires amending this decision."
- **[Consumer contract](../../product-consumer-contract.md), tranche 1.**
  Kit apps zone: "Leave green; do not product-brand." becomes "Leave green and do not product-brand, or omit one that `omittable_apps` names."
  A new section, _Omitting Kit Apps_: "List the Kit Apps you do not use in `config/product/omitted-kit-apps.json` and delete their directories in the same commit.
  Root then holds no proof whose subject is those Apps; Packages stay covered. `kit-upgrade` prunes upstream changes to them.
  To carry one again, restore it from the inherited commit and drop its entry in one commit."
  _Pulling kit upgrades_, step 2, gains: "prune the omitted Kit Apps".
- **GLOSSARY, tranche 1**, under _Composition_:
  "**Kit App**: an App the Kit owns, an Example App or a starter. A Product carries it unchanged or omits it. _Avoid_: template."
  "**Omitted Kit App**: a Kit App that a Product has declared it does not carry. The Product holds none of its files and none of its proofs; the Kit still proves it. _Avoid_: retired, removed, skipped."

[ADR-0001](./0001-primary-axis-packages-compose-apps.md) is not amended ([open point 5](#open-points)).

## Open points

Each point carries a recommendation; the operator decides it on acceptance or in the tranche named.

1. **Scaffolder, tranche 1.**
   `create-product` reads the live `starter-api` and `starter-web` manifests in its preflight and the live `mcp-example` sources for an MCP scaffold, and its self-test copies and links `mcp-example`.
   _Recommendation:_ the self-tests read those inputs from the inherited commit, which the preflight self-test already checks out, so they keep running in every Product.
   `create-product` itself already refuses a checkout that holds the inheritance marker, so an omission never reaches it.
2. **Better Auth self-test, tranche 1.**
   The four `test:root-gate-better-auth:*` groups copy live `starter-api` migrations and link modules under `starter-api`.
   _Recommendation:_ sync `core,audit` from the catalog into a temporary App and link the modules from a Package that depends on them.
   Never skip it: [ADR-0025](./0025-request-authorization-snapshot.md) D4 proves the version that the Product's lock resolves.
   Tranche 1 can do this before tranche 0, because `example-api`, the catalog source until then, stays carried.
3. **Product Dependabot, tranche 1.**
   The check refuses any changed or deleted Kit manifest, and the renderer builds its ignore list from the Kit workspace manifests.
   _Recommendation:_ accept the deletion of an omitted App's manifest only, while an edited or replaced manifest still fails.
   Read omitted Apps' registry names from the inherited commit, so the Kit-owned ignore list does not shrink with an omission.
   A spike at the start of tranche 1 decides whether the unchanged inherited root scan stays valid with lock rows for absent workspaces; if not, an omission requires the rendered scan.
4. **`bun.lock` rows for absent workspaces, tranche 1.**
   The lock keeps one workspace row and one link per Kit App.
   Bun's [install documentation](https://bun.com/docs/pm/cli/install) states that a frozen install skips a locked workspace whose manifest is missing, and fails if a remaining workspace depends on it.
   _Recommendation:_ a Product never edits those rows for an omission.
   A spike on the pinned Bun proves a frozen install with the rows present, whether `bun install` or `bun add` in a Product drops them, and the next upgrade merge after a Kit change to an omitted workspace's dependencies.
   The tranche is done when a Product with omissions upgrades across such a change without a manual lock resolution, and `lock-ranges:check` and `lock-provenance:check` accept the result.
5. **ADR-0001's "Example apps must stay non-trivial enough to force real package APIs".**
   _Recommendation:_ no amendment. The sentence binds the Kit, which keeps every App and every proof; omission changes what one Product carries, not what the Kit proves.
6. **Empty partition plan on push, tranche 2.**
   Requiring a Product partition before omitting `example-api` keeps every push rule, but it adds jobs to a Product that needs no partition.
   Accepting an empty plan on push would require changing the deploy-gate loader and the push rules of [ADR-0024](./0024-root-single-quality-gate.md) D5.
   _Recommendation:_ keep the requirement, and revisit only when a Product without partitions asks to omit `example-api`.
7. **`demo_items`, tranche 0.**
   The catalog's opt-in `demo` set holds `0011_demo_items.sql`, the synthetic demo table of `example-api`.
   _Recommendation:_ move it with the other files. Products already receive it through the catalog, it is not Product domain, and no Package code uses it; retiring the `demo` set is a separate decision.

## Slicing plan

| Tranche | Scope                                                                                                                                                                           | Size          | Depends on                |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- | ------------------------- |
| 0       | D9: SQL source in `packages/db/kit-schema/`, journal check, Package tests and tooling repointed, literal-path check; ADR-0008 and ADR-0012 amendments; open point 7             | `size:F-full` | Acceptance                |
| 1       | D2 to D8 and D10 for `example-web`, `mcp-example`, `starter-api` and `starter-web`; open points 1 to 4; ADR-0009, ADR-0022 and ADR-0024 amendments, consumer contract, glossary | `size:F-full` | Acceptance; not tranche 0 |
| 2       | `example-api` in `omittable_apps` and its D5 to D7 rows; ADR-0023 amendments; open point 6                                                                                      | `size:F-full` | Tranches 0 and 1          |

Tranche 1 may land in several pull requests while `omittable_apps` stays empty until the last one.
The loader refuses every declaration while that list is empty, so no Product can omit an App before every consumer handles it.
Each tranche ships in a Kit release whose notes carry the Product action.
A Product adopts in its own pull request that declares and deletes in one commit and runs the full bar.

## Consequences

- **Capacity:** a Product push sheds up to four of the seven Kit App jobs counted in go-silex/unkillable-kit#336 with tranche 1, and the three `example-api` jobs with tranche 2, minus any partition the Product adds under D5.
- **Proof:** only proofs whose subject is an omitted App leave a Product. Packages, Product Apps, the install and the lock keep their proofs under the Product's own inputs.
- **Kit maintenance:** every gate that reads a Kit App goes through the loader; the self-proof (D10) and the literal-path check (D9) hold that rule.
- **Root commands:** showcase and development commands such as `cf:showcase:*`, `db:*`, `test:e2e:ci` and `i18n:check` fail loudly in a Product that omits their App; none is a gate.
- **Upgrades:** an omitted App no longer causes modify/delete conflicts, and a Kit App that the Kit adds arrives carried.
- **Local checkouts:** ignored leftovers, such as installed dependencies, stay under an omitted App's directory until the developer deletes them.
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
