# Kit schema sync (product D1)

**Normative:** [ADR-0008](./architecture/adr/0008-kit-schema-identity-product-compose.md).  
**Catalog (kit):** `config/kit/kit-schema-modules.json`.  
**Manifest (product, allowed new file):** `apps/<product>-api/kit-schema-manifest.json`.

## Source bytes

Identity is the catalog's **module `id` + `kitSha256`**, not the example-api `NNNN_` filename. Sync hashes its `source_root`, `packages/db/kit-schema/*`, which no Wrangler configuration applies; the `example-api` journal holds byte-identical copies.
`packages/*/migrations/` hold READMEs only, and `@kit/auth` does not export `./migrations/*`; `bun run wrangler-migrations:check` rejects any Wrangler `migrations_dir` under `packages/`.

The `tasks` set adds `kit_tasks_stage_org_guard` for stage ownership and includes the `0019` contract. Neither proves remote application. Follow expand/deploy/contract ordering and inspect purge counts before authorized contract apply. FK rebuilds in `apps/example-api/migrations-pending/` aren't journaled, catalogued or synced; their headers specify per-database counts, approvals and promotion.

The `notifications` set adds the `notifications` id from `0023_notifications.sql`, leaving pending `0021`/`0022` untouched. It is opt-in and does not add a governed Module or disable Inbox. Compose `notificationsDrizzleSchema` from `@kit/notifications/schema`; use `@kit/notifications/repos` for persistence. Include `audit` when composing administration writes, which commit into the existing `audit_events` table. The pure root needs no SQL; each consumer composes producer wiring and an external Delivery runtime separately from schema sync.

The additive `impersonation` id from `0024_impersonation.sql` belongs to `core`. It creates default-off Platform Role permissions and delegations tied to existing Better Auth session records; it grants no authority merely by being installed. Compose the tables through `kitAuthSchema` from `@kit/auth/schema`. Apps using the repositories retain `audit`, including for required start/configuration events and pre-dispatch request attempts.

The `credential_generation` id from `0029_credential_generation.sql` belongs to `core`. Apply it before deploying the Worker that checks hosted MCP grants. Existing hosted MCP clients must authorize once after upgrading.

The opt-in `oidc_provider` set adds OAuth/JWT tables; the migration stores bytes without encrypting them. See [encryption](../../packages/auth/README.md#oidc-private-jwk-encryption).

## Happy path (greenfield)

1. Create `apps/<product>-api` that **imports `@kit/*`** — do not `cp -R apps/example-api`.
2. Sync kit modules. The fresh default includes `core,audit`, required by the [Better Auth mount contract](./product-consumer-contract.md#better-auth-mount):

```bash
bun --no-env-file --config=config/kit/bunfig.gates.toml --no-install scripts/kit/kit-schema-sync.ts --app apps/<product>-api
```

3. Product domain SQL starts at **`1000_`**. Leave `0009`–`0999` for later kit appends (`NNNN_kit_*`).

For opt-in sets, add `--modules core,audit,rbac` (only if you mount those routes) or
`--modules all` (every catalogued module, not the default). Keep `audit` when mounting Better Auth.

With no `--modules`, a fresh Product selects and records `core,audit`; an existing manifest selects `core` ∪ its recorded `sets`, never silently adding `audit` on upgrade. To add a set explicitly, name `core` and all recorded sets. A single non-core set exits 1 while any core id is absent. An explicit list that omits a recorded set exits 1 when that set has catalog ids absent from `modules`, and names those ids. Opt out by deleting the set from `sets` (applied module rows stay). A Product that mounts Better Auth cannot opt out of `audit`: its `rate_limit_buckets` table is required by the throttle, without which every non-exempt auth request returns 500. `all` records every catalog set at that run, not future sets.

## Existing clone (already copied example-api)

D1 journal = filename. Do **not** rename applied files. Do **not** rewrite `d1_migrations`.

1. Freeze domain history already at `0009`–`0020` (or whatever you applied).
2. Adopt kit files already present. `--adopt` is fail-closed: selected modules must match kit bytes (or already be recorded). It does **not** append missing modules.

Add `--adopt` to the schema sync command above. Without a manifest, the default is `core,audit`.
Unclaimed files matching another catalog set exit 1 and print `run without --adopt: --modules core,<sets>`.
Use the printed union of requested sets and sets on disk: adoption cannot append a missing id
of a partial set (`0012` present, `0016` absent).

To append later, run the schema sync command above with `--modules core,audit` and no `--adopt`.

3. Later kit modules **append** as local `NNNN_kit_*.sql` (e.g. `0021_kit_rate_limit_audit.sql`).
4. **New** product domain SQL at **`1000_`** — never in `0001`–`0999`.

## Last-resort `cp -R apps/example-api`

If you cloned the dogfood app: run `--adopt` **immediately**, then follow the existing-clone rules. This is not day-0.

## Check

`--check` prints the sync plan and writes nothing. It exits 0 when the same sync would write nothing, 2 when it would write, 1 on a refusal below. It proves files, not applied migrations. The [validate template](./templates/product-validate.example.sh) runs it.

## Fail-closed (script)

| Event                                                                                                  | Sync                                                                                                                                                                 |
| ------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Published module `id` bytes changed (catalog `kitSha256` ≠ live SQL, or recorded product sha ≠ kit)    | **Fail** — kit must add a **new** id, never mutate the old one                                                                                                       |
| `--adopt` selected module not present (sha/header miss)                                                | **Fail** — lists unmatched ids; does not write a partial manifest                                                                                                    |
| `--adopt`, missing manifest, or `sets` absent, and an unclaimed file matches an unselected catalog set | **Fail** — prints `run without --adopt: --modules <union>`. That command records present files and appends missing ids. `--adopt` cannot, because it does not append |
| Manifest missing, or `modules` not an object, while a `-- kit-schema:` file exists                     | **Fail** — does not rebuild a core-only manifest                                                                                                                     |
| Target resolves to a Kit App (an `apps/<name>/` prefix of `config/kit/zero-edit-zones.json`)           | **Fail** — a Kit App journal is applied SSoT, never a sync target                                                                                                    |
| Dest `NNNN_kit_<id>.sql` already exists                                                                | **Fail**                                                                                                                                                             |
| Kit band `0001`–`0999` exhausted                                                                       | **Fail**                                                                                                                                                             |
| Explicit `--modules` omits a set still listed in `sets` that has catalog ids absent from `modules`     | **Fail** — names those ids; does not write a partial selection                                                                                                       |

Occupied local `NNNN` (including frozen clone domain files): skip that number and append the next free prefix **in 0001–0999**. Product `1000_` files do not occupy kit slots.

Product edits of `apps/example-api/migrations` are forbidden by **zero-edit**, not by this script.

Append-only: never rewrite an applied local file.

Run one schema sync at a time per Product checkout. Don't edit its manifest or migrations during sync.

## Manifest

Product-owned. JSON keys (see [`templates/kit-schema-manifest.example.json`](./templates/kit-schema-manifest.example.json)): `version`, `app`, `sets`, `modules.<id>.kitSha256`, `modules.<id>.productFile`. `sets` records the fresh default, explicit `--modules`, and `--adopt`. A manifest without `sets` is migrated once from recorded ids and canonical `-- kit-schema:` headers, then written. `kitSha256` is the hex sha256 of **kit source bytes** (not of the headed product copy). Do not dual-edit the catalog by hand in a product.

## Not this doc

- Code glue: import `createBetterAuth` from `@kit/auth/factory` (ADR-0008 **D6**). Do not copy `example-api/src/lib/better-auth.ts` as the factory.
