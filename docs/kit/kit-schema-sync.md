# Kit schema sync (product D1)

**Normative:** [ADR-0008](./architecture/adr/0008-kit-schema-identity-product-compose.md).  
**Catalog (kit):** `config/kit/kit-schema-modules.json`.  
**Manifest (product, allowed new file):** `apps/<product>-api/kit-schema-manifest.json`.

## Source bytes

Identity is catalog **module `id` + `kitSha256`**, not the example-api `NNNN_` filename.
Sync hashes `packages/db/kit-schema/*`; Wrangler does not apply this source root.
The `example-api` journal holds identical bytes.
`packages/*/migrations/` hold READMEs only. `@kit/auth` does not export `./migrations/*`;
`bun run wrangler-migrations:check` rejects a Wrangler `migrations_dir` under `packages/`.

The `tasks` set adds stage guard `kit_tasks_stage_org_guard` and the `0019` contract.
Neither proves remote application. Follow expand/deploy/contract order and inspect purge
counts before authorized contract apply. FK rebuilds in `apps/example-api/migrations-pending/`
are not journaled, catalogued or synced; their headers specify counts, approvals and promotion.

The `notifications` set adds the `notifications` id from `0023_notifications.sql` and the additive `notification_retry_deadline` id from `0031_notification_retry_deadline.sql`, leaving pending `0021`/`0022` untouched. It is opt-in and does not add a governed Module or disable Inbox. Compose `notificationsDrizzleSchema` from `@kit/notifications/schema`; use `@kit/notifications/repos` for persistence. Include `audit` when composing administration writes, which commit into the existing `audit_events` table. The pure root needs no SQL; each consumer composes producer wiring and an external Delivery runtime separately from schema sync.

The `impersonation` core id from `0024_impersonation.sql` adds default-off Platform Role
permissions and delegations; installation grants no authority. Compose tables via
`kitAuthSchema` from `@kit/auth/schema`. Apps using its repositories retain `audit`
for start, configuration and pre-dispatch attempts.

Core modules `organization_representation` and `organization_representation_confirmation`
install [default-off Organization representation](./product-consumer-contract.md#organization-representation-opt-in)
without changing V1 storage.

The opt-in `oidc_provider` set adds OAuth/JWT tables; the migration stores bytes without encrypting them. See [encryption](../../packages/auth/README.md#oidc-private-jwk-encryption).

The opt-in `oidc_subjects` set (0044) adds the empty table that binds OpenID subjects to existing Users, and a trigger that refuses a new provider link to a bound User whose email is unverified. See [adoption](../../packages/auth/README.md#adopt-the-bindings).

The opt-in `oidc_sessions` set (0045) adds the empty table that tracks sessions opened from an OpenID sign-in. Use it with `oidc_subjects`. See [revalidation](../../packages/auth/README.md#revalidate-sessions-and-receive-logout).

The opt-in `oidc_session_auth_time` set (0047) adds one nullable column to the `oidc_sessions` table, for an App that limits sessions from the time of authentication. Use it with `oidc_sessions`; a sync that only records `oidc_sessions` does not add it. See [adoption](../../packages/auth/README.md#adopt-the-authentication-lifetime).

The opt-in `passkeys` set (0046) adds the empty table that holds WebAuthn credentials of existing Users. See [passkeys](../../packages/auth/README.md#passkeys-opt-in).

The opt-in `login_addresses` set has two modules: 0036 fails on a normalized collision or non-ASCII address, so run its [adoption check](../../packages/auth/README.md#adopt-the-set) first; 0037 creates the empty request table.

## Happy path (greenfield)

1. Create `apps/<product>-api` that **imports `@kit/*`** — do not `cp -R apps/example-api`.
2. Sync kit modules. The fresh default includes `core,audit`, required by the [Better Auth mount contract](./product-consumer-contract.md#better-auth-mount):

```bash
bun --no-env-file --config=config/kit/bunfig.gates.toml --no-install scripts/kit/kit-schema-sync.ts --app apps/<product>-api
```

3. Product domain SQL starts at **`1000_`**. Leave `0009`–`0999` for Kit appends.
   Prefer UTC timestamps such as `202612161030_add_widget.sql` (`YYYYMMDDHHMM_<slug>.sql`)
   to avoid sequential-number collisions across parallel branches. Wrangler D1's numeric
   order places these after Kit `0001`–`0999` and legacy Product `1000`–`9999` files.

For opt-in sets, add `--modules core,audit,rbac` (only if you mount those routes) or
`--modules all` (every catalogued module, not the default). Keep `audit` when mounting Better Auth.

With no `--modules`, a fresh Product selects and records `core,audit`; an existing manifest selects `core` ∪ its recorded `sets`, never silently adding `audit` on upgrade. To add a set explicitly, name `core` and all recorded sets. A single non-core set exits 1 while any core id is absent. An explicit list that omits a recorded set exits 1 when that set has catalog ids absent from `modules`, and names those ids. Opt out by deleting the set from `sets` (applied module rows stay). A Product that mounts Better Auth cannot opt out of `audit`: its `rate_limit_buckets` table is required by the throttle, without which every non-exempt auth request returns 500. `all` records every catalog set at that run, not future sets.

## Existing clone (already copied example-api)

D1 journal = filename. Do **not** rename applied files. Do **not** rewrite `d1_migrations`.

1. Freeze domain history already at `0009`–`0020` (or whatever you applied).
2. Adopt kit files already present. `--adopt` is fail-closed: selected modules must match kit bytes (or already be recorded). It does **not** append missing modules.

Add `--adopt` above. Without a manifest, the default is `core,audit`. Unclaimed files
matching another set exit 1 and print `run without --adopt: --modules core,<sets>`.
Use that union: adoption cannot append a missing id of a partial set (`0012` but not `0016`).

To append later, run the schema sync command above with `--modules core,audit` and no `--adopt`.

3. Later kit modules **append** as local `NNNN_kit_*.sql` (e.g. `0021_kit_rate_limit_audit.sql`).
4. **New** Product domain SQL starts at **`1000_`** — never in `0001`–`0999`.
   Use the UTC timestamp convention above to avoid parallel-branch collisions.

## Last-resort `cp -R apps/example-api`

If you cloned the dogfood app: run `--adopt` **immediately**, then follow the existing-clone rules. This is not day-0.

## Check

`--check` prints the plan without writing: 0 if sync would not write, 2 if it would,
1 on refusal. It proves files, not applied migrations. The
[validate template](./templates/product-validate.example.sh) runs it.

## Fail-closed (script)

Sync refuses when:

- A published module's `kitSha256` differs from the Kit SQL or the recorded Product
  hash. Publish a new Kit id instead.
- `--adopt` cannot find a selected module by SHA or header. It lists missing ids.
- An unclaimed file matches an unselected set during adoption, or with no manifest or
  no `sets`. Use the printed `run without --adopt: --modules <union>` to adopt present
  files and append missing ids.
- A `-- kit-schema:` file exists without a manifest or without its `modules` object.
  Sync does not recreate a core-only manifest.
- The target is a Kit App, the destination exists, or the `0001`–`0999` band is exhausted.
- Explicit `--modules` omits a recorded set with missing ids. Sync names the missing ids
  and leaves the selection intact.

Append after the highest **0001–0999** prefix (including frozen clone domain files), or start at `0001`. Never fill gaps; `1000` and up do not count.

Product edits of `apps/example-api/migrations` are forbidden by **zero-edit**, not by this script.

Append-only: never rewrite an applied local file.

Run one sync per Product checkout; don't edit its manifest or migrations during sync.

## Manifest

Product-owned: see [`templates/kit-schema-manifest.example.json`](./templates/kit-schema-manifest.example.json).
Keys: `version`, `app`, `sets`, `modules.<id>.kitSha256`, `modules.<id>.productFile`.
`sets` records the fresh default, `--modules`, and `--adopt`. If absent, it is migrated
once from recorded ids and canonical `-- kit-schema:` headers. `kitSha256` hashes
**Kit source bytes**, not the headed Product copy. Never dual-edit the catalog in a Product.

## Not this doc

- Code glue: import `createBetterAuth` from `@kit/auth/factory` (ADR-0008 **D6**). Do not copy `example-api/src/lib/better-auth.ts` as the factory.
