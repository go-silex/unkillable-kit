---
title: 'ADR-0027 — Products omit unused Kit Apps by declaration'
status: accepted
normative: true
date: 2026-11-30
amended: 2026-12-13
axial: false
summary: 'Products omit unused Kit Apps by declaration; Kit SQL leaves example-api'
---

# ADR-0027 — Products omit unused Kit Apps by declaration

Omission is not a skip. The promoted tree stays proved.

## Decision

**D1.** A Product may omit a Kit App: no file of it, and no Root proof of it. The Kit keeps every App and proof. Omission is Product mode only ([ADR-0009](./0009-kit-namespace-polarity-inheritance-marker.md) D5). Packages are never omitted. No declaration means no change. Omitting is not retiring.

**D2.** `omittable_apps` in `config/kit/zero-edit-zones.json` lists eligible `apps/<name>/` prefixes. A Product cannot change it. Current names: `example-alerts`, `example-api`, `example-web`, `starter-api`, `starter-web`, `starter-web-shell`, `mcp-example`. The inherited list wins. An App joins only after D10 passes with it omitted. Declaration `config/product/omitted-kit-apps.json` is strict JSON, a regular file, never a symlink:

```json
{ "version": 1, "apps": ["example-web"] }
```

`apps` is a non-empty array of distinct roster names. No other key. No expiry. Deleting the file omits nothing.

**D3.** `scripts/kit/lib/kit-apps.ts` is the only parser. It validates before the first Root task, with no install. No consumer branches on directory existence. Ownership uses the full roster; proofs use the carried roster. Present means Git tracks or stages `apps/<name>` or below, or any file or symlink is on disk, except ignored content under `node_modules`, `dist`, `.turbo`, `.wrangler` and `coverage`. A symlink in place of those directories counts. Discovery never enters an omitted prefix.

Fail closed, naming the App: Kit-mode declaration; invalid file, JSON, version or key; empty, duplicate or unknown `apps`; not omittable; declared omitted but present; missing carried manifest; a dependency on an omitted App; a tier, partition or exception under an omitted App. No declaration omits nothing.

**D4.** Product mode accepts only deletion of inherited paths under an omitted prefix. Any other change fails. Carried Apps stay protected. Dependabot accepts that manifest deletion and nothing else.

**D5.** Coverage drops omitted Apps. Plans and the join share the loader result. An omitted-App receipt fails the join. Push plans cover the remaining tree. A declaration change selects the full bar and Tooling. `example-api` needs no partition declaration. Declarations that exist stay required.

**D6.** Skip a Root task only when its subject is an omitted App, and name that App. Package, Product, install and lock proofs keep running; omitted inputs are re-sourced, never skipped. `smoke:mcp` skips without `mcp-example`. `openapi:check` skips without `example-api`. `env:check` skips that App's schema and example vars; root env and secret scan still run. `extract-dry-run` uses carried manifests and re-sources the compose proof. `doc:check` resolves Kit links into an omitted App at the inherited commit. `debt:check` counts omitted markers there. `build:kit` keeps carried Apps. Remaining Wrangler configs stay validated; the Kit still requires one. No Wrangler config passes only when every Kit App that ships one is omitted. `better-auth:check` still inventories the Product's compositions. The orphan scan is a Kit proof only.

**D7.** A Product self-test reads no omittable App file and runs no module installed under one. Fixtures are inherited or synthetic. Tools come from the root or a Package. Omission skips no self-test. The declaration selects the Tooling lane.

**D8.** `kit-upgrade` stops if an entry is no longer omittable, and drops a retired App's entry in the merge. It stops if a merged path would overwrite ignored content. Prune only when `MERGE_HEAD` names that tip: drop tracked and conflicted paths under omitted prefixes, keep ignored content, resolve modify/delete to deletion. No rename detection with a declaration. A cross-prefix rename stops the upgrade. A lock conflict auto-resolves only for omitted-App rows the Product pruned. Any other row stays manual. Keeping a pruned file fails zero-edit. A new Kit App is carried until declared.

**D9.** Kit SQL source is `packages/db/kit-schema/`, not a journal ([ADR-0008](./0008-kit-schema-identity-product-compose.md) D2). `wrangler-migrations:check` refuses any `migrations_dir` under `packages/`. `example-api` keeps the applying journal, byte-identical, with no rename. Product `kit-source:` headers may name the old path. Wrangler is not retargeted ([ADR-0012](./0012-kernel-persistence-request-context.md) D1). `migrations-contract:check` judges the source chain in every tree and never exempts it. Release evidence stays bound to the bytes and the journal that first applied them. Product mode does not judge a Kit release against Product refs. The catalog must pass without `example-api`. Package source must not contain a literal Kit App path.

**D10.** One Product-mode fixture per omittable App, plus one omitting all, each passing inventory, both plans and the join. Each D3 failure is named at the no-install loader. Discovery ignores a Wrangler file under an omitted prefix. Outer proof does not rerun Package Vitest already covered at that SHA and is not part of its own recipe. Upgrade tests prove prune, and that an unopened merge, an ignored collision, a cross-prefix rename and another conflict stop.

## Supporting rules

`create-product` refuses a checkout that holds the marker. The Better Auth self-test syncs `core,audit` from `source_root` into a temporary App and must not be skipped. Dependabot reads omitted registry names from the inherited commit. Do not edit `bun.lock` merely to omit an App. The `demo` set is catalog SQL; runtime ownership stays `example-api`. Declare and delete in one commit, then run the full bar.

## Rejected

Skipping proofs of present Apps; per-file exceptions; inferring omission; omitting Packages; retargeting the journal; removing Example Apps ([ADR-0001](./0001-primary-axis-packages-compose-apps.md)).
