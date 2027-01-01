# Product consumer contract — zero-edit upstream

**Goal:** a product repo that takes this kit as `upstream` must **not** modify kit-owned files in divergent ways.  
Pulling `upstream/main` should only conflict when the **product** deliberately touches a shared surface or when kit deletes/renames something the product depended on (acceptable: fix forward).

**Expected conflict:** `.dev/stack.yml` is co-owned. Before upgrading, choose a
Product `release.component`. Merge only the [Product fills](#stack-map-devstackyml)
into the Kit file; losing `release.model` or `landing.mode` can make `/promote`
default to staging-train.

**OK:** product breaks after pull → fix product.  
**Not OK:** product and kit both edit `lefthook.yml` / `package.json` / workflows in different directions forever.

---

## Mental model

```text
┌─────────────────────────────────────────────────────────┐
│  kit monorepo (packages · apps/example-* · CI · scripts)│
└──────────────────────▲──────────────────────────────────┘
                       │ git fetch/merge upstream only
                       │ (product never push upstream)
┌──────────────────────┴──────────────────────────────────┐
│  product repo                                           │
│  origin = product                                       │
│  ADD only: apps/<product>-* · product docs · optional   │
│            product-only workflows (new files)           │
│  DO NOT edit kit-owned paths below                      │
└─────────────────────────────────────────────────────────┘
```

**Axis:** kit = shared capability; product = new apps + config **outside** kit paths.

Which GitHub repo is kit HEAD vs mirror / which URL to set as `upstream` is **operator topology**, not this contract.  
Machine gates here only care: product does not dual-edit kit paths; `upstream` is fetch-only for products.

---

## Zones

| Zone                                                                                                                          | Owner                                         | Product may                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ----------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/*`                                                                                                                  | **kit**                                       | **Read / import only.** No product strings. Change → PR on **boilerplate**, then pull.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Kit apps: the `apps/<name>/` entries of `protected_prefixes` in `config/kit/zero-edit-zones.json` (the list is authoritative) | **kit**                                       | Leave green and do not product-brand, or omit one that `omittable_apps` names. Omitting `example-api` needs no replacement partition declaration (ADR-0027 D5); Root then skips `openapi:check` and the `env:check` checks of that App. `zero-edit`, `migrations-contract:check`, `extract-dry-run`, the banlist and `kit-schema-sync` read that list ([ADR-0009](./architecture/adr/0009-kit-namespace-polarity-inheritance-marker.md) D2): an `apps/` directory it does not name is a Product App, except that `extract-dry-run` rejects the reserved name `example-web-branded` even in Product mode.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `apps/<product>-api                                                                                                           | web                                           | mcp`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | **product** | **Create freely** (new dirs). |
| `lefthook.yml` and `.lefthook/**`                                                                                             | **kit**                                       | **Do not edit.** Inherit the pre-push wrappers and configuration together from Kit upgrades. Do not fork hooks through a tracked Lefthook local overlay; zero-edit does not detect those overlays (ADR-0009 D3).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `package.json` root scripts (validate:full, build:kit, …)                                                                     | **kit**                                       | **Do not edit.** Product scripts → `apps/<product>-*/package.json` or `scripts/product/*.sh` called from product workflow.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `bunfig.toml`                                                                                                                 | **kit**                                       | **Do not edit.** Install-time supply-chain policy (`minimumReleaseAge`, [security-dependabot.md](./security-dependabot.md)). `bun.lock` source, scope-registry and `trustedDependencies` exceptions for Product dependencies go in the optional, Product-owned `config/product/lock-policy.json`; it only adds to `config/kit/lock-policy.json`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `.github/dependabot.yml`                                                                                                      | **Kit policy, bounded Product configuration** | Remains protected. Only the canonical Product App scan generated below may diverge; no broad root scan, inherited-workflow scan, empty updates or permanent exception.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `.github/dependabot.yaml`                                                                                                     | **Kit-reserved alternative filename**         | **Do not create**, including with an exception. GitHub accepts this name too; the Kit ships none and requires the canonical `.yml` path to avoid an alternate scan.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `biome.json` · `knip.ts` · `turbo.jsonc` · `tsconfig.json` · `commitlint.config.{js,cjs,mjs,ts}`                              | **kit**                                       | **Do not edit** unless promoting a kit-wide change upstream first. The protected root `knip` script loads `knip.ts` with `--config knip.ts`, so that script never loads a root `knip.json`, `knip.jsonc`, `.knip.json` or `.knip.jsonc`. Knip still merges a `knip` key of the root `package.json` under `knip.ts` and takes the workspace set from a root `pnpm-workspace.yaml`; both paths are kit-owned (`protected_files`). Product Worker apps need no edit: knip ignores the `cloudflare` pseudo-dependency (`cloudflare:workers`) for every workspace via a root-level `ignoreDependencies`, and the root `tsconfig.json` covers `apps/*/scripts/**/*.ts`. Product App stylesheets served from `public/` need no edit either: knip reads the `<script>` tags of `index.html`, not its `<link>` tags, so a root-level `ignoreFiles` covers `apps/*/public/**/*.css` (unused-file reports only).                                                                                                                                                                                                     |
| `AGENTS.md` · root `README.md` · root `GLOSSARY.md` · `docs/kit/*` kit                                                        | **kit**                                       | **Do not edit.** Product narrative → `docs/product/*` or `apps/<product>-*/README.md`. A product glossary stays under `docs/product/`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `docs/agents/issue-tracker.md`                                                                                                | **kit**                                       | **Do not edit.** Tracker contract read by the agent skills at this fixed path; repo-agnostic, so it is inherited unchanged. Listed in `tool_mandated_paths` (the one carve-out to the inventory, [ADR-0009](./architecture/adr/0009-kit-namespace-polarity-inheritance-marker.md) D1 amendment) and in `protected_files`; any other `docs/*` path outside `docs/kit/` / `docs/product/` still fails. Product additions (lanes, extra label families) → `docs/product/issue-tracker.md`. Create its eight labels from its § Labels; `issue-triage init` is an optional shortcut that keeps this file byte-identical (`contract: keep-existing`) — [start-product](./playbooks/start-product.md) day-0 step 5.                                                                                                                                                                                                                                                                                                                                                                                              |
| `.dev/stack.yml`                                                                                                              | **product** (after inheritance)               | **Fill** `name`, `backend.path`, `release.component`, and either `frontend.path` or a whole-block `frontend: null` (API-only; keep it on upgrade; no frontend App) so the filled values differ from upstream. The guard compares values, not filesystem existence ([Roxabi/roxabi-boilerplate-cf#591](https://github.com/Roxabi/roxabi-boilerplate-cf/issues/591)). No zero-edit exception ([Roxabi/roxabi-boilerplate-cf#260](https://github.com/Roxabi/roxabi-boilerplate-cf/issues/260)). `landing.mode` is inherited (`merge-on-green` or `native` only). `check-stack-contract` rejects any `landing.required_checks` — `merge-on-green.yml` owns that list. It also rejects any `bun.*version` key, a new `review.roster` `never`, a lower `max_agents`, and a change to the pinned `commands.*`.                                                                                                                                                                                                                                                                                                   |
| Root `LICENSE`                                                                                                                | **product** (after inheritance)               | **Keep or choose.** Not in `protected_files`: zero-edit neither guards nor inventories it, and it never takes an exception. Every Kit merge, the independent-parent join included, keeps its pre-merge presence and bytes ([Pulling kit upgrades](#pulling-kit-upgrades)). Otherwise a notice identical to the Kit's takes a later Kit edit without any conflict, and a Product without one adopts the incoming MIT `LICENSE`. A Product chooses or changes its terms only in its own reviewed commit, before adding its own material, never inside a Kit merge. A Product cloned from the Kit starts with the Kit's MIT `LICENSE`; keeping it is then a choice, never a default. The Kit's MIT notice for all inherited Kit material is the protected `docs/kit/licenses/MIT.txt`, a copy of the Kit's root `LICENSE`. Kit Packages and Example Apps declare `MIT` in their own manifests; the protected root `package.json` declares no license. These Kit notices state only the Kit's terms: they neither license a Product's own material nor describe any separate agreement that covers a Product. |
| `scripts/kit/` · `tooling/`                                                                                                   | **kit**                                       | **Do not edit.** Product helpers → `scripts/product/` only. `tools/` must stay absent or empty ([ADR-0009](./architecture/adr/0009-kit-namespace-polarity-inheritance-marker.md) D2); executable → `scripts/kit/`, data → `config/kit/`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `.dev.vars` · `.env` · CF secrets                                                                                             | product / env                                 | **Never commit.** Copy from `*.example`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Wrangler product worker names / DB ids                                                                                        | product app                                   | Only under **`apps/<product>-*/wrangler.toml`** (new file). `migrations_dir` must not resolve under `packages/` (not the apply path).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

- **Kit workflows:** do not edit `.github/workflows/*` outside the Product prefix; dual
  editing is a contract violation. `zero-edit` rejects any tracked file there neither in
  `protected_files` nor named `product-*` ([ADR-0009](./architecture/adr/0009-kit-namespace-polarity-inheritance-marker.md) D3).
  Workflows named by `kit_only` stay protected in the Kit and are absent from a Product. Do not restore them.
- **Product workflows:** add top-level `product-*.yml` or `product-*.yaml` files only.
  Product owns the optional `config/product/staging-pin.json` declaration.

For young Product dependencies, security fixes included, follow the
[exemption policy](./security-dependabot.md#young-version-exemptions): list each exact reviewed
version, young transitives included, in `config/product/lock-policy.json`
`minimumReleaseAgeExcludes`. Never use `--minimum-release-age 0` for a new resolution. Kit rows
never wait.

### Product Dependabot configuration

GitHub fixes the path at `.github/dependabot.yml`. The Kit owns root and protected manifests;
the Product owns other `apps/*/package.json` files. Shared names do not change ownership.

Stage new or changed App inventory, then generate and stage the scan:

```bash
bun --no-env-file --config=config/kit/bunfig.gates.toml scripts/kit/configure-product-dependabot.ts
git add .github/dependabot.yml
```

Commit both through normal hooks before `bun run zero-edit` and final gates. For an existing
scan the gate checks `HEAD` too, so it holds until inventory and refresh are committed.

The generator scans tracked Product App directories and ignores version updates for registry
names from Kit workspaces (root and workspace manifests). Product-only names keep weekly updates;
alerts are unaffected. See the [example](./templates/product-dependabot.example.yml).
Generation requires Product identity, complete history, a committed inherited baseline, no
protected manifest drift, and at least one App.

Zero-edit accepts only exact generated bytes as an alternative to inherited bytes. Exceptions
cannot legitimize stale, broadened or disabled scans or edits to the renderer or ownership
policy. The unchanged inherited root scan is a legacy state; migrate it when onboarding Apps.

Keep the Product scan through an upgrade merge. `kit-upgrade` refreshes it, including Kit
ignores. For manual upgrades, commit the merge and marker first, then regenerate and commit
through normal hooks before pushing or running final gates. The generator refuses open merges
and uncommitted markers. If a hook rejects the preserved scan, obtain a Kit-side migration;
do not bypass the hook, weaken lineage, or take the Kit root scan.

Directories limit scans, not mutations of the shared lock. Zero-edit forbids cross-owner robot
diffs and automatic admission withholds them even with an exception. Get Kit fixes and inherited
pins through inheritance. For an urgent security fix to a Kit-shared name, bump it in the Kit
first. Review the whole `bun.lock`, preserve other workspaces' ranges and resolutions, and prove
frozen installation. For a Product-only update the robot cannot produce, use the [manual route](./security-dependabot.md#kit-and-product-ownership);
never restore files or drop lock changes to pass.

## Omitting Kit Apps

List the Kit Apps you do not use in `config/product/omitted-kit-apps.json` and delete their directories in the same commit.
Root then holds no proof whose subject is those Apps; Packages stay covered. `kit-upgrade` prunes upstream changes to them.
To carry one again, restore it from the inherited commit and drop its entry in one commit.
If that was its last entry, delete the declaration instead; if `bun install` had pruned its lock rows, rerun it.
This declaration does not add or remove [Kit-only maintenance tools](#kit-only-maintenance-tools).

## Kit-only maintenance tools

Every Product omits the maintenance files and root commands named by `kit_only` in `config/kit/zero-edit-zones.json`. The Kit and supported mirrors keep every named file, command and Kit proof. That property is the only list: do not copy it into another document, declaration or exception.

This is not an App omission. There is no Product declaration. Carrying or omitting Apps does not change the set. The inherited Git tip supplies the property; editing the zones file does not. A present `kit_only` path fails the upgrade's final `zero-edit`.

The generator omits these tools at creation. Each upgrade removes newly listed files and commands
and refuses conflicting Product edits. For [first adoption](#starting-from-an-older-pin), use the
incoming upgrader. Never delete files by hand or advance the marker to simulate adoption.

## Product local database commands

The root `db:migrate` and `db:seed` commands operate on the kit's `example-api` only. A product runs its own workspace scripts:

```bash
cd apps/<product>-api
bun run db:migrate
bun run db:seed
```

Those scripts name the product Worker and local database; do not modify the root scripts to fan out across product Apps.

## Stack map (`.dev/stack.yml`)

After inheritance, `.dev/stack.yml` is Product-owned, not in `protected_files` ([ADR-0009](./architecture/adr/0009-kit-namespace-polarity-inheritance-marker.md) D3, [Roxabi/roxabi-boilerplate-cf#260](https://github.com/Roxabi/roxabi-boilerplate-cf/issues/260)).
Instead of byte-equality, `bun run stack-contract:check` runs `scripts/kit/check-stack-contract.ts`: Kit mode checks shape; Product mode diffs the working tree against `git show <upstreamCommit>:.dev/stack.yml`.

| Key                         | Who fills it                                                                                                                                                                                                                                                                                                                                                                                                              |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`                      | product — must differ from upstream                                                                                                                                                                                                                                                                                                                                                                                       |
| `backend.path` / `frontend` | product — `backend.path` is `apps/<product>-api` and must differ from upstream. Fill `frontend.path` (`apps/<product>-web`) or, for an API-only product, replace the whole `frontend` block with `frontend: null`. Keep that null on upgrade. No frontend App is required. The guard compares values, not filesystem existence; `~`, implicit empty, `Null`, a quoted string, a missing key, and a partial map still fail |
| `release.component`         | product (tag prefix `<component>/vX.Y.Z`) — choose your own value; `roxabi-boilerplate-cf` and `unkillable-kit` are rejected                                                                                                                                                                                                                                                                                              |
| `worktree.copy`             | Product — add `apps/<product>-api/.dev.vars` and `.env` to copy the principal's real files before setup seeds missing files. Keep these additions on upgrade.                                                                                                                                                                                                                                                             |
| `worktree.setup`            | Inherit the exact command from the Kit. On upgrade take the new Bun command and drop `commands.worktree_setup`; omp-build reads `worktree.setup` directly.                                                                                                                                                                                                                                                                |
| `release.model`             | inherited `trunk`                                                                                                                                                                                                                                                                                                                                                                                                         |
| `landing.mode`              | inherited `merge-on-green`; override to `native` only on native branch protection                                                                                                                                                                                                                                                                                                                                         |
| `landing.required_checks`   | forbidden — `check-stack-contract` rejects any value; `.github/workflows/merge-on-green.yml` owns the list                                                                                                                                                                                                                                                                                                                |

On [upgrade](#pulling-kit-upgrades), preserve the Product values above and take Kit keys otherwise. No `bun.*version` keys or `review.roster` `never` entries absent upstream; do not lower `max_agents`.

## Product release preparation (opt-in)

Opt in via the [workflow example](./templates/product-release-prepare.example.yml).
Product changes come only from `docs/product/CHANGELOG.md`, not Kit history.
The newest released heading needs its exact local tag on a Product commit
(with the inheritance marker) ancestral to the source. No heading means first
release, regardless of tags. Strict Kit changelogs list releases; legacy pins
link to their changelog. Publish manually.

---

## Kit schema vs product schema (D1)

Normative: [ADR-0008](./architecture/adr/0008-kit-schema-identity-product-compose.md) · operator: [`kit-schema-sync.md`](./kit-schema-sync.md).

Do not edit or clone `apps/example-api/migrations/*`. Append Product SQL through [schema sync](./kit-schema-sync.md#happy-path-greenfield); domain SQL starts at `1000_`. The manifest records selected sets ([Manifest](./kit-schema-sync.md#manifest)).

Auth glue: [start a product](./playbooks/start-product.md#day-0-checklist) step 8 — import `@kit/auth`, do not copy the Example App factory.

`@kit/auth` 1.7 selects `account.issuer`. Sync and apply catalog module `better_auth_1_7_additive` **before** deploying a Worker on `@kit/auth` 1.7. Package bump first → `no such column: issuer` on sign-in, session lookup, and password reset.

### Authentication reads and Organization-context migration

Follow [Migrate to request authorization](./playbooks/migrate-request-authorization.md) for the
removed exports, route wiring and response changes, Better Auth enrollment, and hosted MCP updates.

### Impersonation V1 migration

Sync the catalog's additive `impersonation` core id (`0024_impersonation.sql` in the Example App journal), retaining `audit` and every other already selected schema set. `kitAuthSchema` exports `impersonationRolePermissions` and `impersonationSessions`; the repositories are available through `@kit/auth/repos/impersonation`. No permission is enabled by the migration or normal demo seed.

The Kit projects the verified Better Auth `sessionId`, never the cookie token. Integration fixtures
should issue real cookies through the shipping Better Auth composition. The shared `/api/me` parser
requires `impersonation` (nullable) and `impersonationPermissions` (independent read/write booleans).

An App composing Impersonation gives the `impersonation` hook to its instance, not a global gate.
Kit guards on each protected route and `betterAuthMount` apply its `fence` and delegation policy;
`operation` is default-deny and `audit` records each business attempt. Both identities must belong
to the pinned Organization; the represented User's live Module grants apply without operator
bypass. Permission to administer Users does not imply permission to impersonate.

Clients send `X-Impersonation-Id` with the exact public delegation id, or `none` for ordinary requests. It never authenticates a request. A stale fence must fail before any Bearer fallback can select another identity. `/api/me` remains available for recovery; `impersonation.active: false` means no business access, not an automatic return to the operator. The stop operation uses the real session and expected delegation id; refetch `/api/me` before assuming which identity is current.

A completed refresh must prove a successful, non-aborted network `/api/me` read for the current identity transition before clearing recovery. Query-library cancellation may resolve with reverted cached data; that value is not authoritative. If refresh is cancelled or no fresh read is witnessed, retain recovery and explicit return until a later successful refresh.

Audit start and permission changes atomically. Persist an attributed request **attempt** before an admitted business handler, without claiming that the mutation committed; trace failure prevents dispatch. Stop must not depend on audit availability. Synchronize principal changes across tabs, discard stale responses, preserve return controls on refresh failure, and never automatically replay a mutation.

V1 does not implement consent requests, consent configuration/status, target notifications, a delegation duration limit or additional reauthentication. These are not optional flags or placeholder interfaces. Full authority constraints are in [ADR-0003 D15](./architecture/adr/0003-multi-tenant-rbac-modules.md#d15--session-bound-impersonation).

### Organization representation (opt-in)

Apply the additive `organization_representation` and `organization_representation_confirmation`
core modules through schema sync, retaining `audit` and `rbac`. Installing them enables nothing.
Platform Impersonation V1 and its permissions stay unchanged.

Follow the [`@kit/auth` composition contract](../../packages/auth/README.md#organization-representation)
for App identity, confirmation, live admission, safe reads, inactivity and recovery.
Evaluate Product policy for the admitted subject, never the actor. Before enabling the
surface, document the Deployment's security-audit retention and compose and prove
the actor's banner and return, refusal and revocation behavior, and subject-only personal
journal access under [D15](./architecture/adr/0003-multi-tenant-rbac-modules.md#organization-representation).

---

## Configuration without forking kit files

| Need                                                                | Do this                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Not this                                                                                                                                                                                                                         |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CI auto-merge                                                       | Repository **`CI_APP_ID`**, **`CI_APP_PRIVATE_KEY`** and `HEAD_AUTH_*` authorization variables; see [CI App setup](./ci-app-setup.md#trust-and-setup). A shared installation requires the [owner exception](./ci-app-setup.md#shared-app-owner-exception).                                                                                                                                                                                                                                                                                                                                                                                                                            | Edit `merge-on-green.yml`; reuse a shared key without that exception or invent other secret names                                                                                                                                |
| Session / CORS / SMTP / CF                                          | `apps/<product>-api/.dev.vars` + CF dashboard secrets. **`CORS_ORIGINS` required** outside `development\|test` (never `*` / `null`). Planes / `[env.staging]`: [`environments.md`](./environments.md)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Commit secrets; edit kit examples permanently; rely on localhost CORS default in staging/prod                                                                                                                                    |
| Worker CSRF / security headers / D1 rate limit                      | `originGuard` + `securityHeaders` from `@kit/auth/hono`; `assertRateLimit` from `@kit/auth/repos/rate-limit` (table `rate_limit_buckets`, schema set `audit`). Better Auth: [§ Better Auth mount](#better-auth-mount), the one mount contract. Retention: `[triggers] crons = ["0 * * * *"]` and a `scheduled` export running `await purgeExpiredRateLimits(createDb(env.DB, schema))`, as `apps/starter-api` does. A run deletes up to 500 rows and may read the whole table: check the account's D1 daily headroom before enabling it or raising its frequency. Staging keeps `crons = []` ([environments](./environments.md)) unless it lists it. Windows over 24 h get a 500      | Copy `example-api` middleware; import rate-limit from `@kit/auth` barrel (pulls Drizzle into the SPA); mount `auth.handler` without the kit throttle; keep a product-side throttle path list                                     |
| Public self-serve sign-up                                           | Set `ALLOW_PUBLIC_SIGNUP=true` on the **product** Worker in `apps/<product>-api/wrangler.toml` `[env.<name>].vars` (durable). Unset / `false` = invite + admin only. SPA `/sign-up` follows `GET /health.allowPublicSignup` (UX only — BA `disableSignUp` is the gate)                                                                                                                                                                                                                                                                                                                                                                                                                | Patch `example-web`; rely on `.dev.vars` for remote                                                                                                                                                                              |
| Product Worker name / D1 / R2                                       | `apps/<product>-api/wrangler.toml` (**new**) · **two** planes, distinct ids ([`environments.md`](./environments.md))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Edit `apps/example-api/wrangler.toml`; copy production `database_id` into `[env.staging]`                                                                                                                                        |
| Product UI routes                                                   | `apps/<product>-web/**`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Patch `example-web` into a product                                                                                                                                                                                               |
| Product AGENTS / frame                                              | `docs/product/AGENTS.md` or app-level AGENTS                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Rewrite root `AGENTS.md`                                                                                                                                                                                                         |
| Durable execution (conversation, plan run, job)                     | Follow [ADR-0018](./architecture/adr/0018-durable-execution-ownership.md); its D5 says when a Product ADR under `docs/product/` is required                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Rewrite or waive root `AGENTS.md` invariant 6                                                                                                                                                                                    |
| Approval notifications                                              | A Product Workflow owner may pass optional `approvalNotifications.opened` and `.closed` ports to `driveFlowRun`. Notices identify the source by `orgId`, `runId` and `taskId`; closed carries the winning approval outcome. Native Workflow retries are bounded to three retries (four attempts total). Delivery is best-effort and may be lost; port failure does not change the approval decision, and forced termination does not guarantee a closed notice. Future E4 App-owned lifecycle guards and App wiring are not delivered here.                                                                                                                                           | Treat notices as approval authority or guaranteed delivery; assume forced termination invokes closed                                                                                                                             |
| Extra CI job / product CD                                           | `.github/workflows/product-deploy.yml` (**new**) or product CF Builds on `apps/<product>-*`. After promotion, opt into [Deploy verify](./deploy-verify.md) (go-silex/unkillable-kit#215): product-owned `config/product/deploy-verify.json`, read from `deploy/<branch>`, lists the health URLs. Tag each deploy with the [TypeScript SHA guard](./deploy-verify.md#version-tag) and return that tag as `versionTag` from the deployed Wrangler environment. The Bash shim stays until go-silex/unkillable-kit#308.                                                                                                                                                                   | Append jobs into kit `ci.yml` · never set `KIT_SHOWCASE_DEPLOY` · never run `cf:showcase:*`                                                                                                                                      |
| CD branch (inherited Deploy gate, Roxabi/roxabi-boilerplate-cf#256) | CF Builds / Pages production branch = **`deploy/main`** (prod) and **`deploy/staging`** (staging), moved only by the kit `deploy-gate.yml` to the newest SHA whose kit CI, Secret scan **and product workflows** are green. Declare those in **`config/product/deploy-gate.json`** (`{"workflows": [".github/workflows/product-ci.yml"]}`, `[]` if none; mandatory, read from the deploy branch); each runs as `name: Product CI` on every push, without a `paths:` filter. Product deploy scripts refuse any other branch. Needs the kit-ci App at repo level and the one-time cutover ([deploy-cloudflare.md](./deploy-cloudflare.md) § Cutover)                                    | Point CF at `main` / `staging` (a red commit ships before CI ends) · push `deploy/*` by hand except break-glass ([deploy-cloudflare.md](./deploy-cloudflare.md) § Break-glass) · put a CF token on GitHub to deploy from Actions |
| Deny push to kit                                                    | **Already in kit** Lefthook + `scripts/kit/deny-upstream-push.ts`; GitHub write ACLs are the backstop                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Copy-paste divergent lefthook or commit a disabling Lefthook local overlay in product                                                                                                                                            |
| Brand / design system                                               | **Design overrides** (below) in `apps/<product>-web`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Edit `packages/ui/**`                                                                                                                                                                                                            |
| UI locales                                                          | Product `apps/<product>-web` owns catalogs and calls `createReactI18n({ catalogs, defaultLocale, storageKey })` from `@kit/i18n/react` once per catalog set at module scope, exporting the pair. Mount its `LocaleProvider` and consume `useLocale()` (`locale`, `locales`, `setLocale`, `showSwitcher`, `m`). **One key = no switcher** (`LocaleSwitcher` hides). For non-React consumers use the pure `createI18n` from `@kit/i18n`.                                                                                                                                                                                                                                                | Call the factory inside a component; hardcode FR/EN buttons; patch `example-web`; fork `@kit/i18n`                                                                                                                               |
| Gate “did we touch kit paths?”                                      | `bun run zero-edit` (in `validate` / `validate:full`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Hope merge conflicts never happen                                                                                                                                                                                                |
| Env completeness                                                    | Product owns inventory for `apps/<product>-*`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Treat kit `env:check` as product-wide (it is **example-api only**)                                                                                                                                                               |
| File-length god-file cap                                            | `config/product/file_exemptions.txt` (copy [`config/kit/file_exemptions.example.txt`](../../config/kit/file_exemptions.example.txt)). Paths only under `apps/<product>-{api,web,mcp}/` with an explicit `# N lines` cap. **One commit** deletes product rows from `config/kit/file_exemptions.txt` and adds them here. product-validate must not export `QG_FILE_MAX` / `QG_FILE_EXEMPTIONS`                                                                                                                                                                                                                                                                                          | Edit `config/kit/file_exemptions.txt`; wildcard / cap-less / `packages/*` / `apps/example-*` lines                                                                                                                               |
| Coverage bar run order                                              | Membership is **discovered** (every workspace with a `test:coverage` script); only the risk tier is declared. Kit workspaces: `COVERAGE_*` tiers in `scripts/kit/test-coverage.ts`. Product Apps only: **`config/product/coverage-order.txt`**, one `<high\|medium\|lower> <workspace>` per line (`#` comments), read in any clone (no `inheritance.json` needed). Run order: tiers high, medium, lower; kit before product within each. A discovered workspace in neither place, a stale or duplicate entry, a Kit workspace named in the file, an unknown tier or a malformed line fails `bun run test:coverage` — no silent default tier. Self-test: `bun run test:coverage-order` | Edit `scripts/kit/test-coverage.ts`; drop `test:coverage` from a product workspace to avoid the bar; split App tests or floors by hand to fit CI ([ADR-0023](./architecture/adr/0023-ci-coverage-partitions.md))                 |
| File-length / folder / import exemptions                            | Kit registers: `config/kit/*_exemptions.txt`. Product caps: `config/product/*_exemptions.txt` (optional). Helpers: `scripts/product/`. Never add files under `tools/` (ADR-0009 D2)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Edit `tools/*`; put product scripts in `tools/`                                                                                                                                                                                  |
| Slack installation and channel checks                               | Keep App guards and compose `createSlack` per [@kit/slack](../../packages/slack/README.md#composition). Install refusal, history and audience checks: [guarantees](../../packages/slack/README.md#guarantees).                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Trust an actor from the browser, copy the bot token out of `@kit/slack`, or reuse an earlier audience verdict.                                                                                                                   |

**Staging pin:** `config/product/staging-pin.json` opts into pinning `staging` from the
Deploy gate's `deploy/main` push, directly or via an identical-tree merge. Do not opt in
a staging-train or edit `staging-pin.yml`.

### Better Auth mount

`createBetterAuth` disables Better Auth's own limiter, including plugin rules. Follow this contract to limit the mount.
For enrolled Apps with non-issuer targets, see the [Root release-target proof](./playbooks/migrate-request-authorization.md#non-issuer-release-targets).

1. **Schema sets `core,audit`:** fresh sync includes both. If `audit` is absent, [sync Kit schema](./kit-schema-sync.md#happy-path-greenfield) with `--modules core,audit` plus every recorded set. Apply migrations before mounting. Without `rate_limit_buckets` (`audit`), non-exempt Better Auth requests fail closed with a 500.
2. **One route: org deny, Kit throttle, handler.** On `/api/auth/*`, run `isBaOrganizationRoute(pathname)` from `@kit/auth` on the raw pathname; return 404 before charging. It guards all `/api/auth/organization/` paths, including future ones. They bypass the Kit role ceiling, Organization status check and audit; use Kit Organization APIs (ADR-0003 D10). Then call `throttleBetterAuthRequest(db, { request, ip, sessionId, auth })` from `@kit/auth/repos/ba-throttle`, then `auth.handler(c.req.raw)`. See `apps/example-api/src/routes/auth.ts`.
3. **Inputs:**
   - `request` is `c.req.raw`. The throttle routes on the raw pathname and reads a body clone.
   - `ip` is `clientIp(c.req)` from `@kit/auth/repos/rate-limit`, passed as returned (`string | null`): never template or default it, or read another header.
   - `sessionId` is `async () => { const session = await auth.api.getSession({ headers: c.req.raw.headers, query: { disableRefresh: true } }); return session?.session.id ?? null }`. Return the verified session id, never the account id, session token or a stub: a constant drops the session bucket. `disableRefresh` leaves session refresh to Better Auth.
   - `auth` is the Kit handle that serves the request, required with or without the OpenID provider. With it, an OpenID client App's server requests spend [their own budgets](./auth-abuse-response.md#openid-server-requests).
4. **No side door:** `auth.fetch`, direct `auth.api.*` calls and other Better Auth mounts do not themselves spend a budget. A product route never sends caller input directly to `auth.api.*` or `auth.fetch`. A server read with the request's own headers (`getSession`, as the throttle and session port do) is allowed.
5. **Kit lists and limits:** deny by default covers the address bucket. The e-mail and session-ending sets are Kit lists, so a plugin endpoint that names an account by e-mail needs a Kit PR. Limits are Kit constants (`BA_THROTTLE_LIMIT`, `BA_THROTTLE_WINDOW_MS`): tighten them through a Kit PR, or in front with a Cloudflare edge rule.

Settle the final response after normal handling, before returning it from the same request.
The shared wrapper needs no action; custom mounts use the
[settlement signature and ordering](../../packages/auth/README.md#better-auth-throttle).
Ignoring settlement keeps the stricter address charge.

For a trusted internal operation, `throttleBetterAuthActorRequest(db, { request, actorId })` from the same repository entry point admits the synthetic Better Auth request before it is handled. The caller must authenticate the actor server-side, bind `actorId` to that verified subject, and separately enforce the operation's authorization and any confirmation. Never take actor authority from a model, request header or client assertion; this limiter authenticates nobody and must not replace the native HTTP mount above. A missing, non-string or blank actor is rejected, including for exempt reads.

Internal requests spend a separate `ba-auth-actor:<actorId>` source bucket, not an IP or session bucket. They use the same exemptions, endpoint list, normalized e-mail bucket, limit and window as native requests. Consequently native and internal calls targeting the same e-mail can deny each other until the window ends. D1 errors fail closed. The actor identity is used verbatim; callers must supply a stable canonical subject, not a session ID.

Buckets, exemptions and residual risks: [`auth-abuse-response.md`](./auth-abuse-response.md).

---

## Foreign org — first product outside kit-hosting org

Kit workflows read fixed credential and authorization variable names. Use a target-only GitHub App in your org; the **names** are not org-specific. Configure `CI_APP_ID`, `CI_APP_PRIVATE_KEY` and all `HEAD_AUTH_*` values as in [CI App setup](./ci-app-setup.md#trust-and-setup). Do not expect `kit-host` org secrets on a foreign org, reuse a shared key, rename the contract variables, or substitute logins for numeric identities. If `CI_APP_ID` is verified absent, use separately authorized manual merge; deploy-gate may still require an App. A missing key, partial configuration or unreadable settings is not inactive mode.

Setup detail: [`docs/kit/ci-app-setup.md`](./ci-app-setup.md). Bootstrap narrative: [`docs/kit/playbooks/start-product.md`](./playbooks/start-product.md).

An active App-only `main` ruleset blocks manual landing, including inactive-App fallback. Follow the operator-approved [bounded disable and restore procedure](./ci-app-setup.md#manual-landing-with-an-app-only-ruleset); its disabled window exposes writer bypass.

> Historical note: kit briefly used `Kit_CI_APP_*`; canonical names are **`CI_APP_*`** only.

---

## Design overrides (accepted — no exception needed)

Customize look and feel without forking `@kit/ui`. Machine-readable list: `config/kit/zero-edit-zones.json` → `design_overrides`.

| Pattern          | Where                                  | How                                                                                 |
| ---------------- | -------------------------------------- | ----------------------------------------------------------------------------------- |
| Tokens           | `apps/<product>-web/src/**/*.css`      | On `:root` / `.dark`: `--primary`, `--radius`, `--overlay`, fonts, sidebar, charts. |
| Composition      | `apps/<product>-web/src/components/**` | Wrap `@kit/ui` primitives in App shells.                                            |
| Tailwind sources | App CSS                                | `@source` Kit UI + App only.                                                        |
| Assets           | `apps/<product>-web/public/**`         | Keep favicons, OG and logos out of the Kit.                                         |

CSS entry, tokens and `ThemeProvider` storage key: [product theme recipe](./ui-kit.md#product-theme-recipe).

**Still need a kit change?** Open a PR on **kit** (promote reusable primitives). Do not brand `packages/ui` in the product repo.

---

## Exceptions (last resort — justified + time-boxed + traceable)

When there is **no** viable design override or product path, and shipping cannot wait for an upstream PR, the product may diverge on a **specific kit path** only if registered in:

```text
config/product/zero-edit-exceptions.json   # PRODUCT repo only
```

Template (kit): [`config/kit/zero-edit-exceptions.example.json`](../../config/kit/zero-edit-exceptions.example.json).

| Field                     | Rule                                                                                                                                                                                                                                                                                               |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `path`                    | Exact repo-relative path of the diverged **kit** file                                                                                                                                                                                                                                              |
| `reason`                  | Why the product needs this (≥10 chars)                                                                                                                                                                                                                                                             |
| `owner`                   | Team or person accountable                                                                                                                                                                                                                                                                         |
| `expires`                 | `YYYY-MM-DD` — **hard fail after date** (renew or remove patch). An `expires` granted or extended on/after `exception_expiry.effective_from` (`config/kit/zero-edit-zones.json`, today `2026-10-03`) may be at most `exception_expiry.max_days` (90) days after the day it was granted — see below |
| `ticket`                  | URL to kit issue/PR or product tracking issue                                                                                                                                                                                                                                                      |
| `alternatives_considered` | Non-empty list (must include design override / product path attempts)                                                                                                                                                                                                                              |
| `why_not_alternative`     | Why those options fail today                                                                                                                                                                                                                                                                       |
| `kit_pr`                  | Optional link to in-flight kit PR that will remove the need                                                                                                                                                                                                                                        |

**Exception is not a license to drift forever.** Prefer: upstream fix → merge `upstream/main` → delete the exception entry (stale entries are warned by the checker).

**Expiry cap.** The grant day is the author date of the first-parent commit that last _extended_ the entry's `expires` (a new entry counts as extended); an uncommitted edit counts as granted today. Entries granted before `effective_from` are grandfathered until they expire; shortening an `expires` never re-dates the grant, extending it does (a renewal is capped from its own day). `OVER CAP <path>` fails the gate. The cap is read from git history, so it is a guard-rail against accidental open-ended exceptions, not tamper-proof: a rewritten author date defeats it, and review of exception PRs stays the control.

```bash
bun run zero-edit
# product: compares HEAD + dirty tree to config/product/inheritance.json → upstreamCommit
# kit:     allowlisted origin, config valid only (no upstream diff)
```

Mode is auto-detected (ADR-0009): inheritance marker → product; kit-origin allowlist → kit.  
`ZERO_EDIT_MODE` is harness-only (requires `ZERO_EDIT_HARNESS_SENTINEL`). There is **no** `ZERO_EDIT_BASE_REF`.

**What a green product-mode run attests.** Zero-edit is a guard-rail against _accidental_ modification of kit-owned files (including by AI agents), not tamper-proof provenance. The base is self-declared by the product, so the checker refuses the cheap ways to move it onto the product's own history: the base must exist locally, be an ancestor of `HEAD`, and **must not descend from the commit that introduced `config/product/inheritance.json`** (that commit and everything after it is product-authored — this also refuses the delete-and-re-add of the marker). A shallow clone fails closed because that ancestry cannot be read. A deliberate maintainer with write access can still pick a base that predates the marker's introduction or rewrite history; real kit integrity is GitHub write ACLs plus review of marker changes (ADR-0009 D4 threat model).

---

## CI zero-edit base (product Actions)

GitHub Actions on a **product** repo has:

- **No `upstream` remote** (checkout only clones `origin`)
- Often a **shallow** history unless you ask for full depth

Kit `ci.yml` therefore:

1. Checks out with **`fetch-depth: 0`** (full history — inherited tip SHAs must be reachable after merge, and the marker lineage check reads the whole ancestry: a shallow clone fails closed, the checker never auto-fetches).
2. If `config/product/inheritance.json` exists, verifies `upstreamCommit` is in history, then runs `bun run validate:full`.
3. Kit / mirror origins (allowlist in `config/kit/zero-edit-zones.json`) run kit-mode zero-edit (no marker).

### Product file: `config/product/inheritance.json`

```json
{
  "version": 1,
  "upstreamCommit": "268536b3874aefd82cc795c6f1c28f445644b5af"
}
```

`kit-upgrade` records the full SHA of the **immediate parent commit actually merged**.
When finishing an open Kit merge by hand, check `git rev-parse --verify MERGE_HEAD` against
the intended parent commit. Put that SHA in `upstreamCommit` and commit the existing marker
with the merge. A release selected with `--ref` can be behind `upstream/main`.

Never substitute a Product commit or delete and recreate the marker. The history check
rejects both.

### Transition to an independent public lineage

The approved public-first target is `go-silex/unkillable-kit`, with an independent Git root.
This planned identity does not assert existence or a passed publication audit. Only the
audited source tree and intended public refs enter it; legacy commits, refs and GitHub
records are not imported. After cutover, maintain Kit changes in the public lineage,
not by indefinite exports from a private bridge.

Direct and mirror-mediated consumers must transition to the new parent; this is neither
an ordinary remote rename nor permission to replace Product history:

1. Work in a full-history disposable clone first. An already-public Product must start from its anonymous public origin only, not from a private clone that may contain additional history. Record the old consumer tip and the Product files, lawful stack values, exception entries and patches, and applied SQL filenames, hashes and schema-manifest records that must survive. The public parent must have no Product inheritance marker.
2. Preserve Product `origin`. Point `upstream` at the approved public parent, keep its
   push URL `no_push`, fetch the exact candidate and check `config/kit/zero-edit-zones.json`.
   Do not use identity environment overrides.
3. Join the independent histories once with a real non-squashed merge (`--allow-unrelated-histories --no-ff --no-commit`). Resolve Kit-owned paths against the new parent's ownership manifest, retaining only approved Product exceptions. Preserve Product-owned content, stack scalars and additions, and all applied migration bytes and manifest identities. Retire removed Kit files rather than silently retaining protected differences. Root `LICENSE` is Product-owned ([Zones](#zones)): before committing, restore its pre-merge presence and bytes, conflict or not, with the `LICENSE` lines of `scripts/kit/kit-upgrade.ts`; `HEAD` is still the pre-merge Product commit during `--no-commit`. Choosing new terms is the Product's own reviewed commit, not part of this merge.
4. Update the **existing** inheritance marker to the public parent tip actually merged; retain its original introduction history. Commit the merge before running ancestry-dependent checks. Both the previous consumer tip and the declared public parent must be ancestors of the result; neither the marker commit nor an arbitrary equal tree is a valid parent pin.
5. Run the applicable Kit and Product checks, then exercise a second, ordinary fetch/merge/marker update from a later public parent tip without `--allow-unrelated-histories`. Verify the same Product and migration preservation obligations again. A fetched but unmerged parent must still fail the ancestry check.

Never push the Product transition merge, legacy history or private bridge to public Kit.
A private Product keeps joined histories on its private origin. Archive source and mirror
repositories only after their consumers transition, retaining their history. Migration,
automation activation, publication and rollback each require separate authorization.

An already-public Product must not become an alternate publication path for a private candidate:

- Start from an anonymous, origin-only, full-history clone at the recorded public Product tip. Never fetch or merge the legacy private Kit source or mirror there, including an update while waiting for the public parent.
- Publish its transition only after the selected Kit parent is anonymously reachable following its own exposure checkpoint. Rehearsals before that checkpoint stay in disposable clones without a public push.
- At the initial transition result, `git rev-list <transition> --not <old-public-tip> <public-kit-tip>` must list exactly the new transition merge commit. Further Product-only changes require their own review; neither the first transition nor a later upgrade may introduce private-only Kit ancestry.
- Push only an explicit reviewed branch refspec, not tags, `--all` or `--mirror`.

Legacy history already published through a Product remains outside the new Kit candidate's bounded audit. That audit neither clears nor withdraws previously public material; any remediation needs a separate owner decision.

The independent-history cases in `scripts/kit/dogfood-zero-edit.ts` exercise synthetic direct and mediated consumers. They do not prove the final public candidate, a real Product migration, hosted CI settings or deployment. The candidate's fresh-clone reader journey and final public-tip checks remain separate publication evidence.

### Local / CI zero-edit parity

```bash
# Local and CI — same path (marker only):
bun run zero-edit
```

Root runs its current-tree checks in Kit and Product mode. After validating context, gate-tooling self-tests may skip in a Product clone: a push runs the Product tooling lane for a tooling zero-edit exception or changes to Product configuration, manifests or the unprotected `bun.lock`; a pull request follows the live inputs of ADR-0024 D5; uncertainty runs it. Hosted, the lane runs only the Product contract, not the Kit's own self-tests; a Product that uses a release or deployment capability runs [its suites](./testing/ops-model.md#opt-in-capability-suites) from its own validation script. An exception does not authorize a protected edit by itself. Run it explicitly when needed; it replaces neither live workspace checks nor Product deployment builds. The [ops model](./testing/ops-model.md#ops-model--local-first-ci-guardrail) documents selection.

Do **not** dual-edit kit `ci.yml` for this — the pattern lives in the kit.  
Do **not** rely on org secrets to fetch private `upstream` solely for zero-edit when the kit tip is already in product history after merge.  
Do **not** use `upstream/main` as the zero-edit base (stale tracking refs ≠ dual-edit — Roxabi/roxabi-boilerplate-cf#103).

---

## Git remotes (every product clone)

```bash
# <kit-parent-url> = whatever your org uses as immediate kit parent (operator-owned).
git remote add upstream <kit-parent-url>   # if missing
git remote set-url --push upstream no_push

# Never from a product clone:
# git push upstream
# LEFTHOOK=0 git push upstream
```

| Remote         | Role                                                |
| -------------- | --------------------------------------------------- |
| **`origin`**   | **Product** repo only (where you push)              |
| **`upstream`** | Immediate kit parent — **fetch-only** on products   |
| **`pushUrl`**  | Must be `no_push` on the parent remote for products |

| Context                                              | Behavior                                                                              |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------- |
| **Kit clone** (no `config/product/inheritance.json`) | **No-op** — maintainers may push any remote                                           |
| **Product** (marker present)                         | Denies remote name **`upstream`** and any URL matching the substring denylist (below) |

**Extra chassis** (optional): `deny-upstream` has no product-side brand builtins. Kit HEAD ships `config/kit/deny-upstream-remotes.json` with `Roxabi/roxabi-boilerplate-cf`, `unkillablecompanies/unkillable-kit` and its former slug `go-silex/unkillable-kit`. `owner/repo` entries match the normalized remote identity (exact). Other entries stay raw URL substrings. Products inherit the kit file and never list kit HEAD. The mirror must not edit that file: kit-mode does not run the protected-path diff; a mirror patch still conflicts on every HEAD inherit. The immediate parent is already denied via the remote name `upstream`. Use `docs/product/deny-upstream.json` only for an extra private chassis. Adding a remote to kit HEAD remains a topology bug.

```bash
# Runtime (session / CI / direnv) — comma-separated, trimmed; prefer repo-unique slugs
export DENY_UPSTREAM_URL_SUBSTRINGS=my-private-chassis

# Or commit product-owned config (zero-edit free path):
# docs/product/deny-upstream.json
# { "urlSubstrings": ["my-private-chassis"] }
```

Do **not** hardcode product chassis names into kit defaults. Prefer full repo slugs (not generic tokens like `api`).

**Client-side only:** this hook is UX / footgun prevention. `LEFTHOOK=0` and `git push --no-verify` still bypass it. Real kit integrity = **GitHub write ACLs** (product has no write to boilerplate / chassis). Proof: `bun run test:deny-upstream` (**CP-DENY** in [`testing.md`](./testing/critical-path.md)).

**Misconfiguration:** a product without `inheritance.json` is treated as a kit clone (`deny-upstream` no-op). If origin is also not in `kit_origin_allowlist`, `zero-edit` fails closed (`cannot classify`). GitHub Fork of a kit repo is still **DENY**: PRs default to the kit parent and private/deletion stay coupled to that network ([`start-product.md`](./playbooks/start-product.md)).

## Git branches

- **Kit HEAD:** Kit PRs target its only branch, `main`.
- **Product trunk:** PRs land on `main`, not `staging`. The optional
  [staging pin](./environments.md#staging-pin-opt-in) feeds `deploy/staging` from
  `deploy/main` directly or via an identical-tree merge. CI listens on both branches;
  do not edit `ci.yml`.

Land [Kit upgrades](#pulling-kit-upgrades) on Product `main`.

---

## Day-1 product bootstrap (no kit file edits)

Start with the [day-0 checklist](./playbooks/start-product.md#day-0-checklist). The generator
sets the fetch-only parent, records the pin and omits the Kit-only tools. Do not reproduce
those steps with a remote rename and a hand-written marker.

1. For subsequent Apps, stage their manifests and [refresh the Product scan](#product-dependabot-configuration).
2. If `apps/<product>-api` exists, [sync Kit schema](./kit-schema-sync.md#happy-path-greenfield).
   Fresh sync selects `core,audit` for the Better Auth throttle. Existing manifests retain
   their sets; add `audit` if absent before mounting Better Auth. Last-resort clones:
   `--adopt` immediately. Product domain SQL starts at `1000_`; prefer unique UTC
   `YYYYMMDDHHMM_<slug>.sql` prefixes to avoid parallel-branch collisions.
3. Enroll each Product App in Root and keep `bun run validate:full` green. Wire Product CI for deployment builds and Product-specific checks (see below).

Product-owned paths (safe for upstream merge):

```text
apps/<product>-api/
apps/<product>-api/kit-schema-manifest.json  # allowed product file (kit schema manifest)
apps/<product>-web/
apps/<product>-mcp/
docs/product/                              # AGENTS, frames, product prose
config/product/inheritance.json           # upstreamCommit = last-merged parent tip (required product)
docs/product/deny-upstream.json            # extra private chassis slugs (optional; not kit HEAD)
config/product/zero-edit-exceptions.json     # last-resort dual-edit exceptions
config/product/file_exemptions.txt         # product-owned file-length caps (optional)
config/product/coverage-order.txt         # required with Product Apps; risk tiers: "<high|medium|lower> <workspace>"
config/product/coverage-partitions.txt    # CI coverage parts: "apps/<product>-<name> <N>", N in 2-8 (optional; ADR-0023)
config/product/coverage-file-weights.json  # optional Product CI part timings
.github/workflows/product-*.yml
scripts/product/                           # product helpers; not required by kit
apps/<product>-web/src/theme/*.css         # design token overrides
```

### Root and Product CI

[Root](./architecture/adr/0024-root-single-quality-gate.md) owns workspace lint, typecheck,
Knip, license, file-length, folder-size, import boundaries and coverage tests. Inherit it unchanged.

Product Apps outside Kit prefixes need `typecheck`, `test:coverage`, a
`makeCoverage` config named for the App directory with a positive measured global floor,
and a tier in `config/product/coverage-order.txt`.

Unpartitioned Apps and Packages share ~90 s estimated groups (30 s per unmeasured
Product App); each has its own receipt. Optional `config/product/coverage-partitions.txt`
declarations keep floors and isolation ([ADR-0023](./architecture/adr/0023-ci-coverage-partitions.md)).

Root validates the full bar. Ready PRs may narrow coverage to Product workspaces
([ADR-0024](./architecture/adr/0024-root-single-quality-gate.md) D4).
Kit pushes, dispatch and local runs keep the full bar. Product pushes to `main` or
`staging` prove Core only, not coverage or Tooling for that SHA. Declared Product
workflows keep their push rules.

The [start checklist](./playbooks/start-product.md#day-0-checklist) requires Product CI:

1. Copy the [script](./templates/product-validate.example.sh) to
   `scripts/product/validate.sh` and substitute the App prefix for `<product>`.
2. Build the SPA with Vite directly, without `tsc`; omit it for API-only Products.
   Dry-run every deployed Wrangler environment (unnamed by default in the
   starter). Never deploy from Product CI.
3. Keep Product changelog and API schema guards. Do not rerun typecheck, tests
   (including MCP), `zero-edit` or `deploy-gate:check`.
4. Copy the [workflow](./templates/product-ci.example.yml) to
   `.github/workflows/product-ci.yml` and list it in `config/product/deploy-gate.json`.
   Use full Git history, Node/Bun setup and the inherited frozen install.
   Delegate to the one Product script, using its direct path if App-local.

In the upgrade PR, enroll every App with floors and any needed partitions and
trim copied Product CI. Before wider adoption, one Product must prove the
300-second Root DAG budget on hosted runs.

`promote-deploy.ts --check` inspects Kit and declared Product workflows. A declared workflow
must be named `Product CI`, run on the push branches without path filters or unprovable job
conditions, resolve its `needs` and local `uses:` callees, and call no remote reusable workflow.
Quote `!` patterns. The three Kit CI light-push producer conditions are the only exception to
the push condition rule. Undeclared Product workflows are also inspected when the local
`refs/remotes/origin/deploy/<SOURCE_BRANCH>` snapshot still requires them; no fetch occurs
(Roxabi/roxabi-boilerplate-cf#331). `continue-on-error` must be absent or boolean false;
local callees need `workflow_call`. Pinned actionlint uses `config/kit/actionlint.yaml`, not a
Product override or PATH binary. Root runs this check on `main` and on `staging` when the
local deploy ref exists. It neither contacts GitHub nor moves a deploy branch. Keep the
template's push-safe draft condition; a step-level `if` does not prove that step runs.

`merge-on-green` uses the same pure declaration parser as promotion / `--check`, but judges a PR rather than a deploy branch: it resolves the **current** base once for each verdict, reads `config/product/inheritance.json` and `config/product/deploy-gate.json` at that immutable base SHA and at the PR head, and requires the union of declared `product-*.yml` workflows. A base without a declaration is allowed only for bootstrap; once Product mode is indicated, the head declaration is mandatory, readable and valid. Each declared workflow **MUST execute on the PR head**: its latest matching run must be completed `success`, name a valid explicit attempt, have a non-empty job list whose jobs on that exact attempt all succeed, and still be completed/successful when reread. A skipped, neutral, missing, queued, cancelled or failed Product run holds the merge; optional Kit checks may conclude `neutral` or `skipped`, but required Kit checks must succeed.

A Product check can hold a merge without waking the gate when it finishes. If it finishes last after the receipt, follow the [wakeup contract](./testing/ops-model.md#merge-wakeup-contract) to resume evaluation.

The initial scan checks admission before Product or Kit quality: an unadmitted PR has no quality verdict, not a green one. Default-ref dispatch still scans eligible open PRs, and its App mint diagnostic does not bypass quality or admission. Assess the repository's shared API capacity before rollout; see the [wakeup contract](./testing/ops-model.md#merge-wakeup-contract) for cost and operator-controlled containment.

Retire a Product workflow in two PRs for the merge hold: undeclare it while keeping its file and green PR-head run, merge, then delete the file. Rename one in the same two: add the new declaration and workflow while undeclaring the old one but keeping its file; both workflows need green PR-head runs because the base/head declaration union still requires the old one; merge, then delete the old file. Those two merges do not retire the deploy obligation. Deletion is legal for `promote-deploy.ts --check` only once the undeclaring commit is what each required local `refs/remotes/origin/deploy/<branch>` snapshot names — `deploy/main`, and `deploy/staging` when that ref exists. That is a promotion onto those branches, not another merge onto `main`. The check does not fetch: a stale local ref keeps the old obligation; a missing ref is bootstrap. A malformed or unreadable deployed declaration, or a real git read failure, fails closed. This merge gate reports structured declaration/read failures. It selects the latest matching workflow path and PR-head SHA, not a particular `pull_request` event, PR base or head repository; it does not prove GitHub event delivery, Product CI wiring in a live repository, branch protection, or an atomic read-and-merge transaction.

### Inherited merge-on-green rollout and recovery

Follow the [Cloudflare deploy runbook's canonical five-stage operator procedure](./deploy-cloudflare.md#merge-on-green-consumer-rollout-and-unreadable-recovery); do not duplicate or alter its commands in a product workflow.

This is process-only and non-atomic; it does not prove event/ref timing, Product workflow wiring, branch protection or a live Product. Local workflow files, declaration checks and inherited configuration leave live Product infrastructure **not proved / not wired** until current repository evidence shows the workflow and its runs.

Do **not** add a kit workflow that filters product package names (it would go red on bare kit clones).  
Do **not** commit live `product-*.yml` into the **kit** repo under `.github/workflows/` — only into product repos.

---

## Pulling kit upgrades

From a clean Product clone with `kit_only` in its inherited Kit, run:

```bash
bun run kit-upgrade
```

If the inherited policy is absent or unknown, [check the starting pin](#starting-from-an-older-pin)
**before** running that command. For unrelated Git roots, follow the
[one-time history join](#transition-to-an-independent-public-lineage) instead.

The script refuses an open merge and never pushes. It does not activate GitHub settings;
see [Product ruleset upgrade](./ci-app-setup.md#product-upgrades).

1. Fetch `upstream`. Report a `packageManager` move and stop at a new App token pin. If the Product
   already contains the target, run `zero-edit` instead of merging. Only a failure at the recorded
   `upstreamCommit` triggers a scan refresh and another check. Never refresh against a superseded pin.
2. Open the merge, prune omitted Apps and `kit_only` paths, drop those root commands, restore the root `LICENSE`, and record the Kit tip.
3. Stage `bun.lock` and the marker. Frozen-install (`--minimum-release-age 0`), unset
   `LOCK_RANGES_ROOT` and run `lock-ranges:check`; run `lock-provenance:check` with an omission
   declaration. Failure leaves the merge open. Ordinary-install-stable locks pass even if
   `--lockfile-only` would re-serialize.
4. Commit as `chore(kit): merge Kit <12-char tip>`, refresh the Product Dependabot scan separately
   if needed, and run `zero-edit`, deliberately refreshing any exceptions that need it.

With omitted Apps or Kit-only files, the merge skips rename detection and stops on a rename into or out of an omitted path.
The ignored-file preview requires Git 2.38+ when ignored files exist and stops on a collision.
Lock conflicts resolve row by row only if no other conflict remains and the Product lock pruned
omitted-App rows; otherwise resolve by hand.

To preview the cached range, run `bun run kit-upgrade -- --check`. It reports notices, commits,
Kit merges and the CHANGELOG location without fetching or writing.

To stop at a particular release, run `git fetch upstream` first, then add `--ref <tag|commit>`
to the preview or upgrade. Supply an exact local tag or full commit ID. Fetch a missing tag with
`git fetch upstream tag <tag>`. With `--ref`, the script skips the fetch and refuses a missing
commit or one outside the cached `upstream/main` before writing anything. It never downgrades.
Use the same commit when resuming.

### If an upgrade stops

- **Open merge:** do not restart. Follow the remaining steps of the script that opened it,
  including the `LICENSE` restore. Never restore an omitted `kit_only` path.
- **Merge committed:** do not merge again. Fix the cause, finish any pending
  [scan refresh](#product-dependabot-configuration) through normal hooks, then run
  `bun run zero-edit` from a clean tree.

  Two stops leave that refresh to finish by hand:
  - `real non-Kit Product repository identity required`: the generator reads the identity from
    `GITHUB_REPOSITORY`, else from a `git@github.com:` or `https://github.com/` origin, not an
    `ssh://` one. Check that `git remote get-url origin` names this Product's repository and pass its
    `<owner>/<repo>` to the generator.
  - A refused scan commit leaves `.github/dependabot.yml` staged, so `kit-upgrade` asks for a clean
    tree. Fix what the hook or Git reported; never bypass it.

  The generator and `zero-edit` read the App inventory from the index. First set aside every other
  change, staged, unstaged and untracked, new App manifests included. Leave the scan of a refused
  commit where it is, and copy any edit of your own to that file outside the checkout before the
  generator overwrites it.

  ```bash
  git status --short # continue only when it lists nothing, or only the scan
  # For an ssh:// origin, prefix this command with GITHUB_REPOSITORY=<owner>/<repo>.
  bun --no-env-file --config=config/kit/bunfig.gates.toml scripts/kit/configure-product-dependabot.ts
  git diff HEAD -- .github/dependabot.yml # review: directories are Apps committed in HEAD
  # No diff: skip the add and the commit.
  git add .github/dependabot.yml
  git commit -m 'chore(deps): refresh Product Dependabot scan' -- .github/dependabot.yml
  git status --short # empty
  bun run zero-edit
  ```

  The pin in `config/product/inheritance.json` does not move. Only once `zero-edit` passes, restore
  what you set aside, staged changes as staged.

For a new `actions/create-github-app-token` pin, establish `CI_APP_ID` mode
([CI App setup](./ci-app-setup.md#trust-and-setup)) before running the merge lines. Verified
absence permits the separately authorized manual-merge path; a nonempty value requires the
installed App's Client ID, valid authorization and a successful mint in a separately authorized
exercise. A missing key or unknown state stops. Review, local gates and CI still apply.

Only after this verification and authorization, replace the same upgrader's arguments with
`--app-mode-verified-for <full-commit>`. Use the exact commit from the stop message, not a tag
or branch. This attests to that cached commit only; it is not a remote check or merge approval.
The upgrader still checks collisions and applies omissions. If the installed script lacks this
option, follow its version's manual procedure after verification.

Resolve renames across omitted prefixes by hand, preserving Product edits. Remove only tracked
or conflicted entries under omitted prefixes. Drop retired Apps from `config/product/omitted-kit-apps.json`
and delete an empty declaration. Stage the resolutions and the marker for the merged tip, then run
the remaining lines by hand. The declaration and marker update land in the same merge commit.

`lock-ranges:check` reads the staged tree in a merge; otherwise it reads the working lock and
probes `HEAD`. A missing offline cache fails it. Resume findings by workspace owner:

```bash
# Product workspace (apps/<product>-*): bun update rewrites that package.json too, so stage both.
(cd apps/<product>-web && bun update <dep>)
git add bun.lock apps/<product>-web/package.json
# A Kit workspace finding often means the text merge kept an old resolution, not a wrong Kit range.
# STOP on that finding: inspect the complete pre-merge, incoming and merged locks;
# resolve without losing/re-resolving Product entries or changing protected manifest ranges.
# If that preservation cannot be demonstrated, obtain a reviewed Kit-side resolution before continuing.
# Stage resolved manifests/patches/lock, then the script validation tail (no re-add before commit):
unset LOCK_RANGES_ROOT LOCK_PROVENANCE_ROOT && git add bun.lock config/product/inheritance.json &&
  bun install --frozen-lockfile --minimum-release-age 0 && bun run lock-ranges:check &&
  (if git cat-file -e HEAD:config/product/omitted-kit-apps.json; then bun run lock-provenance:check; fi) &&
  git commit -m 'chore(kit): merge Kit'
# Then the conditional Product scan refresh and final zero-edit from scripts/kit/kit-upgrade.ts.
```

For Kit-zone conflicts, restore Kit bytes and move Product changes to a Product path or design
override. Apply the omission rules above instead of restoring omitted Apps. Preserve the Product
scan in a `.github/dependabot.yml` conflict; do not restore the legacy scan. After the merge and
marker commit, regenerate it with the inherited generator, commit any refresh through normal
hooks, then run `zero-edit` and local gates before pushing ([configuration](#product-dependabot-configuration)).

Root `LICENSE` is not a Kit zone. On conflicts, restore its pre-merge `HEAD` presence and bytes
by hand. Changes to Product terms need their own reviewed commit. Review the full shared `bun.lock`:
taking the Kit lock wholesale may erase or re-resolve Product dependencies.

If the Product build breaks after an upgrade, fix Product code or contribute the fix in Kit first.

### Starting from an older pin

Before crossing any release, follow its CHANGELOG **Product actions** in order. In particular,
a Product still using [scheduled GitHub alerts](./observability.md#upgrade-from-scheduled-github-alerts)
must switch senders **before** inheriting their removal.

Read `upstreamCommit` in `config/product/inheritance.json`. Inspect
`git show <upstreamCommit>:config/kit/zero-edit-zones.json` at that exact commit, not the
working copy. If the pin is unreadable or not an ancestor of `HEAD`, stop and recover the
[recorded parent](#product-file-configproductinheritancejson) first.

- **`kit_only` present:** use the [normal upgrade](#pulling-kit-upgrades), even if the old
  `worktree.setup` still calls Bash.
- **`kit_only` absent:** use the incoming checkout below. Even `v0.17.0`, which switched the
  Dependabot refresh to TypeScript, cannot apply the policy. If the Product lacks
  `scripts/kit/resolve-tree-identity.ts` or `config/kit/bunfig.gates.toml`, first
  [prepare the old checkout](#preparing-a-bash-only-checkout). The incoming upgrader needs both.

For a direct Kit parent, the checkpoint below contains the policy, the new setup command and
all eight old entry points alongside their replacements (go-silex/unkillable-kit#308).
It is a commit on `main`, **not** a published release. With a mirror, use its maintainer's
equivalent commit on the immediate parent, never a different repository's pin.

From the clean Product root, point `incoming` at a separate, clean, trusted Kit checkout
of the target. Keep hooks enabled and `upstream` [fetch-only](#git-remotes-every-product-clone).
The target must be reachable from `upstream/main`, but need not be its latest commit.
To preview first, add `--check` alongside `--ref`.

```bash
target=851c0f73c4ba1fced31e2b05057290b2147742bd
incoming=/absolute/path/to/incoming-kit
git fetch upstream &&
  test "$(git -C "$incoming" rev-parse HEAD)" = "$target" &&
  bun --no-env-file --config=config/kit/bunfig.gates.toml --no-install \
    "$incoming/scripts/kit/kit-upgrade.ts" --ref "$target"
```

[If the upgrade stops](#if-an-upgrade-stops), use that incoming script until the merge is
committed. Keep the Product's [stack values](#stack-map-devstackyml) and take the Kit's
`worktree.setup`. Verify the result before returning to the normal command:

```bash
test "$(bun --no-env-file -p 'require("./config/product/inheritance.json").upstreamCommit')" = "$target" &&
  git merge-base --is-ancestor "$target" HEAD &&
  bun run zero-edit && bun run stack-contract:check
```

No starting pin loses support here. Kit maintainers must explicitly approve a minimum pin
and [verify a published release](https://github.com/go-silex/unkillable-kit/issues/1149)
before retiring a route. Each Product owner confirms its own migration.

#### Preparing a Bash-only checkout

The `v0.16.0` script takes only `upstream/main` and calls the Node generator **after** merging.
Instead, run `git fetch upstream tag unkillable-kit/v0.40.0` and verify that
`git rev-parse 'unkillable-kit/v0.40.0^{commit}'` prints `69c2fd196609e493c6acea9af9048eaaed228536`.
Use the manual merge instructions from the **pre-merge** checkout with that commit in place of
`upstream/main`, including the App pin check, `LICENSE` restore, marker, scan refresh and
`zero-edit`. If commitlint rejects the old message, use `git commit -m 'chore(kit): merge Kit'`.
This intermediate release supplies the missing files, not `kit_only`. Continue with the incoming
checkout above.

---

## Inherited code-scanning alerts

On upgrade, an alert on a [Kit-owned path](#zones) whose contents match `upstreamCommit` in
`config/product/inheritance.json` is **inherited**. The Product fixes alerts on its own paths.

1. Keep the Kit file and the check unchanged. Do not edit the file, add a zero-edit exception,
   dismiss the alert to pass the check, or exclude paths, reduce queries, lower failure thresholds
   or disable analysis. A failed check still blocks `merge-on-green`.
2. Escalate privately to Kit maintainers via [SECURITY.md](../../SECURITY.md): provide the rule,
   Kit path and `upstreamCommit`. Do not report the alert in public or include exploit details.
3. Track the fix with the Kit maintainers. Once they merge it, take it with `bun run kit-upgrade`.
4. After the upgrade merges, confirm scanning on the Product's default branch shows the alert
   fixed. If it is still open, escalate back to the Kit maintainers.

---

## What may still “break” (acceptable)

**Opt-in Staging pin** (go-silex/unkillable-kit#281): add
`config/product/staging-pin.json` (`{"enabled": true}`) on `main` and set the CI App bot's
numeric `HEAD_AUTH_BOT_USER_ID`. Not for staging-trains. Red on divergence or conflict:
[sync manually](./environments.md#staging-pin-opt-in).

| Event                                                                                                                                            | Response                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Kit renames package API                                                                                                                          | Product adapts imports                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Kit tightens banlist / extract / zero-edit                                                                                                       | Product removes leaks or registers exception                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Kit changes auth (Better Auth M3)                                                                                                                | Product follows ADR + examples                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Kit adds validate:full step                                                                                                                      | Product must stay green (no edit of script if possible; if product needs more, add **product** CI file)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Kit cancels Root core, Root coverage and `ci` at eight minutes and warns for jobs past 300 seconds (go-silex/unkillable-kit#958)                 | Root core and coverage, Product workspaces included, run as separate jobs; `ci` joins these and any required Tooling receipts. A Product does not run the Kit outer proof and does not need its receipt. After inheritance, optimize Product-owned fixtures and setup without removing controls, lowering floors or weakening isolation, then time the complete quality path against 300 seconds from run/job timestamps. A Product does not lengthen these timeouts; its independent workflow timeouts are unchanged. If one App cannot fit, the Product may declare `apps/<product>-<name> <N>` (N in 2-8) in `config/product/coverage-partitions.txt`, editing no App or Kit zone; CI runs native Vitest parts and one merge under unchanged floors; local `validate:full` stays monolithic. Its merge needs `coverage/<App directory>/coverage-summary.json` from `makeCoverage('<App directory>')`, or fails closed. On a warning, raise N (at most one per test file) or recalibrate weights. Each part adds a job (total, peak runnable), private Actions minutes and one-day RAW artifacts. Before Product admission, prove merged-equals-monolithic coverage and a full hosted run within 300 s; delete it once unneeded ([ADR-0023](./architecture/adr/0023-ci-coverage-partitions.md)). |
| Declared Product workflow has no pull-request run, or any job is skipped on the PR                                                               | `merge-on-green` holds. Make the existing declared workflow run on pull requests for its target branch and make every job complete `success`. Only a product intentionally without Product CI may declare `{"workflows":[]}`; that does not bypass a workflow declared by the base until the undeclare PR merges.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Inheriting `.dev/stack.yml` (Roxabi/roxabi-boilerplate-cf#260, Roxabi/roxabi-boilerplate-cf#591)                                                 | `stack-contract:check` goes red until `name`, `backend.path` and `release.component` differ from the inherited file, and `frontend` is either a differing `frontend.path` or the canonical null scalar `frontend: null` (replace the whole block; keep that null on upgrade; no frontend App). The guard compares values, not filesystem existence. On the next `git merge upstream/main`, keep those scalars and any `worktree.copy` additions; take kit keys for the rest — keeping the product file wholesale drops `release.model`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Exception `expires` date passed                                                                                                                  | Gate red until patch removed or exception renewed with new justification                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Exception granted or extended on/after `exception_expiry.effective_from` with `expires` more than 90 days out                                    | `OVER CAP <path>`: shorten the `expires` to ≤ grant day + 90 days. Older exceptions stay valid until their own `expires`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `upstreamCommit` points at a Product commit                                                                                                      | Restore the [original marker's history](#product-file-configproductinheritancejson) and record the actual Kit parent of the merge.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Kit adds or removes a workspace under `packages/*`                                                                                               | Run `bun install` before pushing: product CI installs with `--frozen-lockfile` and fails on a lockfile that still lists the old workspace graph. `bun install` does **not** re-check a version the merge kept: that is `lock-ranges:check` (next row)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| A merge keeps a `bun.lock` resolution outside a product range (Roxabi/roxabi-boilerplate-cf#319)                                                 | `bun.lock` is co-owned and merged as text, so it can keep a kit resolution that a product range no longer admits. Bun 1.4.0 does not re-check a locked version whose spec text is unchanged: on a product's inherit merge (`488ffd8`, Roxabi/roxabi-boilerplate-cf#319) plain `bun install`, `--force` and `--frozen-lockfile` all exited 0 and left `bun.lock` byte-identical. `bun run lock-ranges:check` (in the sync block and `validate:full`) names the workspace, dependency, range and version. Repair a product workspace with `bun update <dep>` from it and stage its `package.json` with `bun.lock` (`bun update` rewrites the range); for a Kit workspace, follow [Pulling kit upgrades](#pulling-kit-upgrades) and reconcile the lock without losing or re-resolving Product entries or changing protected manifest ranges. Do not take the Kit lock wholesale.                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Kit bumps `packageManager` (Bun)                                                                                                                 | Workers Builds reads the inherited pin. **Pages only:** set `BUN_VERSION` to the new pin before the merge reaches the branch feeding `deploy/<branch>`; the sync block prints a reminder. On both images, start with the [TypeScript Bun guard](./deploy-cloudflare.md#4b-bun-and-node-versions), then `&& <existing build>` if any. Set `SKIP_DEPENDENCY_INSTALL=1` when the command installs, so it installs after the check. An empty Workers build command runs no check. The Bash shim stays until go-silex/unkillable-kit#308.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Kit protects `.node-version` and `.nvmrc` (Roxabi/roxabi-boilerplate-cf#316)                                                                     | After the inherit merge, `zero-edit` goes red on a product `.nvmrc` (the kit ships none) and on a product `.node-version` that differs from the kit's. Take the kit file and drop the other one: `git checkout upstream/main -- .node-version` and `git rm .nvmrc`. Your builds then run the kit's Node major; unset any dashboard `NODE_VERSION` ([deploy-cloudflare.md](./deploy-cloudflare.md) §4b). A product that needs another major registers an [exception](#exceptions-last-resort--justified--time-boxed--traceable) or asks the kit                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Kit renames root `CONTEXT.md` to `GLOSSARY.md` (Roxabi/roxabi-boilerplate-cf#333)                                                                | Accept the rename. Do not keep a root `CONTEXT.md`. A product glossary under `docs/product/` is product-owned; retarget any link that pointed at the kit file.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Kit renames root `knip.jsonc` to `knip.ts` (Roxabi/roxabi-boilerplate-cf#415)                                                                    | Inherit the rename as is: take the kit `knip.ts` and delete any root `knip.jsonc`. The root `knip` script names its config file (`--config knip.ts`): once you inherit the pin, that script no longer loads a root `knip.json`, `knip.jsonc`, `.knip.json` or `.knip.jsonc`, so such a file is inert, not an override. The pin selects the config file only: Knip still merges a `knip` key of the root `package.json` under `knip.ts`, and `package.json` protection is what keeps a product from adding one. Before this change the unpinned script already loaded a root `knip.json` instead of the kit config. If yours did, `bun run knip` can turn red with the findings it hid: fix them, or register a justified, time-boxed and traceable [exception](#exceptions-last-resort--justified--time-boxed--traceable) on the affected Kit path or ask the Kit, then delete the file. Do not promote Product-specific exclusions into the upstream Kit `knip.ts`. The kit Knip rules do not change; `knip.ts` replaces `knip.jsonc` in the protected root files. Zero-edit still does not see a gitignored root `pnpm-workspace.yaml`, an ignored file under `protected_prefixes`, or `skip-worktree` / `assume-unchanged`. CI is the guardrail (Roxabi/roxabi-boilerplate-cf#426).             |
| Kit protects root `pnpm-workspace.yaml` (Roxabi/roxabi-boilerplate-cf#422)                                                                       | After the inherit merge, `zero-edit` goes red on a product root `pnpm-workspace.yaml` that Git reports (the kit runs on Bun and ships none). It does not see a gitignored copy, an ignored file under `protected_prefixes`, or `skip-worktree` / `assume-unchanged`. CI is the guardrail (Roxabi/roxabi-boilerplate-cf#426). Knip read that file whatever `--config` named, and its `packages` list replaced `package.json#workspaces`. Delete a reported file: `git rm pnpm-workspace.yaml`; workspaces stay in the kit-owned `package.json#workspaces`. If yours excluded a workspace, `bun run knip` can turn red with the findings it hid: fix them, or register a justified, time-boxed and traceable [exception](#exceptions-last-resort--justified--time-boxed--traceable) on the affected Kit path or ask the Kit. Do not promote Product-specific exclusions into the upstream Kit `knip.ts`.                                                                                                                                                                                                                                                                                                                                                                                             |
| Kit validates ADR frontmatter in `doc:check` (Roxabi/roxabi-boilerplate-cf#349, Roxabi/roxabi-boilerplate-cf#359)                                | `doc:check` now reads every kit ADR's `related` paths and the ADR index. Keep the inherited paths still named by retained ADR frontmatter. Historical evidence citations were removed from retained ADRs; the optional recorder is retired. Old local recorder authentication output must stay private; `/artifacts/` remains ignored. This change does not purge history. It also loads each kit ADR's frontmatter with the running Bun's YAML reader: run it with the inherited `packageManager` Bun. Product ADRs belong under `docs/product/`, which this check does not scan.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Kit runs `deploy-gate:check` in `validate:full` (Roxabi/roxabi-boilerplate-cf#317)                                                               | The required `ci` job goes red on a declared workflow the check cannot prove runs on push. The conservative proof recognizes exact `always()` and push-event equality or inequality atoms; an OR needs one proven operand and an AND needs every operand proven. Other functions and atoms, including `!github.event.pull_request.draft` or `success()`, are not presumed true. The condition `github.event_name != 'pull_request' \|\| !github.event.pull_request.draft` passes because its known push atom proves the OR. Alternatively, delete the `if`. Pinned actionlint independently validates expression syntax. `bun run deploy-gate:check` locally lists every finding; the rules are in [CP-DEPLOY-GATE-CHECK](./testing/critical-path.md)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Kit judges kit workflows, `continue-on-error`, and callee `workflow_call` in `deploy-gate:check` (Roxabi/roxabi-boilerplate-cf#325)              | `ci.yml` and `secret-scan.yml` use the same push and job rules as a declared workflow, without requiring the name `Product CI`. `continue-on-error` other than boolean false fails on an inspected job, step, or callee. A local callee whose `on` has no `workflow_call` fails even when the tree is not a git project. A present but undeclared product workflow file does not fail unless the local deploy ref still requires it (Roxabi/roxabi-boilerplate-cf#331). A clean semantic check then runs pinned actionlint (`config/kit/actionlint.version`) with `-config-file config/kit/actionlint.yaml`; a product `.github/actionlint.yaml` cannot ignore those syntax errors. A step-level `if` is still not refused, and the push `if` rule still does not evaluate the other `\|\|` operand. See [CP-DEPLOY-GATE-CHECK](./testing/critical-path.md)                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Kit gates destructive D1 migrations (Roxabi/roxabi-boilerplate-cf#257) and duplicate prefixes (go-silex/unkillable-kit#530)                      | `migrations-contract:check` replays migration chains, including new files, in local SQLite to catch removals or redefinitions of tables, views, columns or unique indexes, or table rebuilds (e.g. a `1001_*` drop). Pin each grandfathered migration once in `config/product/migrations-contract-grandfathered.txt` (`<path> <sha256>`, product app paths only, never a new migration); a product path in the kit register `config/kit/migrations-contract-grandfathered.txt` is a config error (Roxabi/roxabi-boilerplate-cf#318). Every new destructive one is a contract step marked `-- kit:contract released=<full sha>` of a release deployed on **every** `deploy/*` branch (before your cutover: `main` and `staging`) ([deploy-cloudflare.md](./deploy-cloudflare.md) §5b). The gate checks locally available `origin/deploy/*` refs, falling back to `origin/main` and `origin/staging` if no deploy refs exist. Release SHA validation is skipped for files already on every selected baseline. It does not read remote D1 journals. Kit modules synced by `kit-schema-sync` are judged at the kit source. Applied duplicate group in a discovered journal, including from outside `apps/`: copy the gate's line into `config/product/migration-prefix-grandfathered.txt`.             |
| Kit adds `flows_run_approvals` (Roxabi/roxabi-boilerplate-cf#32)                                                                                 | Set `flows` gains module `flows_run_approvals`. Flows products re-run `kit-schema-sync` with no `--modules` (recorded `sets` are included, Roxabi/roxabi-boilerplate-cf#274) and apply it before deploying a Worker that wires `awaitApproval`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Kit adds run cancel (Roxabi/roxabi-boilerplate-cf#226)                                                                                           | New route `POST /api/flows/runs/{runId}/cancel` (session owner/admin only; `sk_` cannot cancel). Wire UI/ops against CAS cancel + best-effort Workflow terminate; do not assume in-flight tool side effects abort                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Kit schema sync records opted-in sets (Roxabi/roxabi-boilerplate-cf#274)                                                                         | Drop `--modules` from product upgrade scripts, or pass every set still listed in `kit-schema-manifest.json` `sets` (always include `core`). An explicit list that omits one of those sets exits 1 and names the new catalog ids. Opt out by deleting the set from `sets`, not by passing a narrower list. A clone `--adopt` with no `--modules` exits 1 if an applied file matches an unselected set — run the printed `run without --adopt: --modules <union>` (adopt cannot append a missing id of a partial set)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Kit adds task receipt outcome `started` (Roxabi/roxabi-boilerplate-cf#229)                                                                       | No route, migration or env change. Reading `receipt_json`: an absent receipt means the port was not called; `started` on a `queued`/`running` run means the effect is in flight; a terminal run never carries `started` (observed `started` is scrubbed to `fail` / `RECEIPT_LOST`; closing an open run that way also sets the run's `error_code` to `RECEIPT_LOST`). Exhaustive typed clients over the OpenAPI enum must add the `started` member                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Kit plan republish is byte-idempotent (Roxabi/roxabi-boilerplate-cf#228)                                                                         | `POST /api/flows/plans` returns **200** with the same `id`/`version` when the posted YAML bytes equal a stored version in that org, including when two publishes overlap and when a version-unique failure re-reads identical bytes. **201** is a new version (`max+1`), including for the same parse or unequal stored bytes under the same key. **409** no longer means "already published". A 409 with `details.reason: 'PLAN_VERSION_RACE'` is a version-unique miss after re-read (retryable). JSON `digest` is still the FNV `plan_digest` index, not the identity key                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Kit schema set `flows` gains `flow_run_events` (Roxabi/roxabi-boilerplate-cf#230)                                                                | Re-run `kit-schema-sync` before a Worker that writes events: no `--modules` once `flows` is recorded in `sets` (Roxabi/roxabi-boilerplate-cf#274); a first opt-in for a product that mounts Better Auth is `--modules core,audit,flows`. Append-only trail; no HTTP list in this ticket                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Kit requires a model allowlist on infer grants (Roxabi/roxabi-boilerplate-cf#227)                                                                | Pass `OrgPolicyFacts.allowedModels` from your own server env (reference parser: example-api `parseFlowAllowedModels` over `FLOW_ALLOWED_MODELS`), never from the plan, the request body or an `sk_` payload. Unset means `[]`, so infer plans fail `EMPTY_MODELS`; an unlisted or missing model fails `MODEL_NOT_GRANTED`. Runs sealed before a list change keep their model ids until they end (no re-check). Stored infer plans whose model is missing or unlisted must be republished under a new plan id (same id → 409). A malformed list is a 500 for infer plans only. Not a RunnerView migration — `runnerViewVersion` stays 1                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Kit allows only whole-value task-output bindings (Roxabi/roxabi-boilerplate-cf#232)                                                              | Plans may use `${{ tasks.<id>.output }}` as an entire arg string leaf only. The Kit driver calls `resolveWholeBindings` with receipt outputs before invoking the Product port. The port receives resolved args; do not resolve them again or resolve `env` / secrets into snapshots.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Kit set `tasks` gains `tasks_assignees_org` and `tasks_org_fk_contract` (ADR-0007 D2)                                                            | Sync and deploy the `0018` expand before syncing the `0019` contract. The contract rebuilds assignees and links with `NOT NULL` + composite FKs and **deletes** rows whose org differs from their task's. **Before it runs on each live D1,** count the rows it would delete (queries in its header); inspect non-zero counts and approve any purge per database. Recovery is D1 Time Travel. The local catalog and journal include the contract; remote application is not established by that fact. Product API change: `assigneeIds` must be members of the task's org (400 `VALIDATION_ERROR` on `assigneeIds`); `@kit/tasks` repo signatures `listAssigneesForTasks(db, orgId, ids)` and `replaceAssignees(db, orgId, taskId, ids, now)` take `orgId`, and `createMemoryD1()` returns `{ db, sqlite, boundParams }`. Products that never mounted tasks do nothing                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Kit adds task assignee mutation deltas (Roxabi/roxabi-boilerplate-cf#473)                                                                        | `replaceAssignees(db, orgId, taskId, ids, now)` now returns `{ added, removed }` for an owned task or `null` when it is not owned, instead of a boolean. Migrate callers to test for `null`, not compare with `true` or `false`; unchanged membership returns two empty arrays. The previous-membership read and replacement execute atomically in one D1 batch. `insertTask(db, row, assigneeIds?)` atomically inserts the task and deduplicated initial assignees in one D1 batch; omitting the argument retains unassigned creation. `TaskMutationEvent.assignees` is optional and separate from audit metadata: create reports unique added assignees and an empty `removed`; updates report exact set differences and omit the field when membership is unchanged. Existing hook callers need no changes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Kit exposes `allowedOperations.decideApproval` on `GET /api/flows/runs/:id` (Roxabi/roxabi-boilerplate-cf#288, Roxabi/roxabi-boilerplate-cf#468) | Advisory only (same pattern as plans list). UI must not invent a client role list. `POST …/approval` re-checks `canDecideFlowApproval` (session + org owner/admin; no platform shortcut). A same-decision repeat while its run is still running and its task is still waiting re-sends the Workflow wake and returns 200 with `woken`; a different or expired stored decision, a run that is no longer running, or a task that is no longer waiting returns 409.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Kit drops platform `super_admin` shortcut for flows admin (Roxabi/roxabi-boilerplate-cf#286)                                                     | `canAdminFlows` / `canCreateFlowRun` are org owner/admin (+ session for create-run) only — same as HITL `canDecideFlowApproval`. A product that relied on ambient `platformRole === 'super_admin'` to toggle plans or create runs must grant the caller an org admin/owner role (or add an explicit audited break-glass of its own).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Kit redacts sensitive tool output at receipt write (Roxabi/roxabi-boilerplate-cf#231)                                                            | Set `sensitiveOutput: true` on tools whose invoke `output` must not land in D1. The Worker passes `isSensitive` from the live registry beside `hasTool` (not a RunnerView field). Absent flag keeps today's capped raw text. Marker is `REDACTED_OUTPUT_MARKER` (`[redacted]`). Does not change `grantClass`, allowlists, or `contentDigest`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Kit bumps `actions/create-github-app-token`                                                                                                      | The sync block in [Pulling kit upgrades](#pulling-kit-upgrades) stops before the merge. Follow [CI App setup](./ci-app-setup.md#trust-and-setup): verified empty permits separately authorized manual merge; active mode requires the target App's Client ID, valid authorization configuration and a successful mint in a separately authorized exercise; missing key or unknown state stops. A mirror that other products inherit from checks its own children before it syncs                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Kit pins Better Auth's own limiter off (Roxabi/roxabi-boilerplate-cf#394)                                                                        | `createBetterAuth` sets `rateLimit: { enabled: false }`. A merge that keeps mounting `auth.handler` alone has no limiter. Before the next deploy, mount per [§ Better Auth mount](#better-auth-mount): `isBaOrganizationRoute`, then `throttleBetterAuthRequest`, then `auth.handler`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Kit denies every Better Auth organization route (Roxabi/roxabi-boilerplate-cf#394)                                                               | The mount answers 404 on every path under `/api/auth/organization/`, reads and `set-active` included, where the old example deny listed mutation verbs. A product SPA that calls `authClient.organization.*` moves to the kit organization APIs (`/api/orgs`, `/api/me`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Kit `clientIp` returns `string \| null` (Roxabi/roxabi-boilerplate-cf#394)                                                                       | It used to return `string`, and `'local'` when `cf-connecting-ip` was absent. It now returns `null` for an absent, blank or non-literal header. Pass it through as returned. Do not template it, default it, or read another header                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Kit `clientIp` returns an IPv6 /64 rate-limit key (Roxabi/roxabi-boilerplate-cf#360)                                                             | IPv6 callers in the same /64 share a key; IPv4-mapped IPv6 uses the IPv4 key. The result is not a full client IP for forensic logs. Consumers needing the full address must read `cf-connecting-ip` directly for that purpose, with its Cloudflare-only trust boundary, rather than using `clientIp`. Continue passing `clientIp` unchanged to the throttle                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Kit Better Auth throttle needs the `audit` migration first (Roxabi/roxabi-boilerplate-cf#394)                                                    | `rate_limit_buckets` ships in set `audit` (catalog id `rate_limit_audit`). Sync with `--modules` naming `core`, `audit` and every set already in the manifest `sets`. Then apply the file the manifest records as `modules.rate_limit_audit.productFile` **before** deploying a Worker that calls `throttleBetterAuthRequest`. Without the table every non-exempt Better Auth request returns 500                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Kit isolates commitlint and pins `commitlint.config.ts` (Roxabi/roxabi-boilerplate-cf#429)                                                       | The commit-msg hook runs `scripts/kit/lefthook-commit-msg.ts`: commitlint runs on Bun from an empty temporary directory with the checkout `GIT_DIR` and `GIT_WORK_TREE` exported, plus absolute repository `--cwd`, kit `--config` and message `--edit` paths. Product `.commitlintrc*`, `package.json#commitlint`, `package.yaml` and `.config/` discovery files no longer load, including executable cosmiconfig meta configs and their options, and a checkout `core.commentChar` still applies: move product rules upstream (kit first) or drop them. The hook remains local-only. A tracked Lefthook local overlay is forbidden but undetected; separately, per-developer `LEFTHOOK*` or `core.hooksPath` can disable it (detection non-claims, ADR-0009 D3, Roxabi/roxabi-boilerplate-cf#430). No CI job lints commit messages                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Kit adds `@kit/infer` (go-silex/unkillable-kit#610)                                                                                              | Compose `complete`. A profile name selects `dynamic/<name>`. Workers AI binding and gateway id only. ADR-0029 is accepted.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Kit adds `@kit/instructions` history (go-silex/unkillable-kit#751)                                                                               | Opt-in. To adopt, sync the `instructions` set (`instruction_history`), apply it before deploying, compose `instructionsDrizzleSchema` from `@kit/instructions/schema` and call `@kit/instructions/repos` from server code after your own authorization. Products that do not adopt it see no change. ADR-0032 is accepted.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Kit adds `@kit/instructions` trials (go-silex/unkillable-kit#752)                                                                                | Opt-in, in the `instructions` set. Adopters get `instruction_trials` (`0039_instruction_trials.sql`) at their next sync and apply it before deploying code that calls `runInstructionTrial`, `readInstructionTrial` or `listInstructionTrials`. Pass the server `@kit/infer` config and Workers AI binding; the trial uses only the definition's Profile with log collection off, at most 5 trials per Organization and UTC day on one D1. Authorize the caller first, optionally guard the reservation with a `prepareD1BatchAssertion` precondition, return the preview only to that caller, and read the trial after `TRIAL_UNCONFIRMED`. `@kit/infer` adds the export `configuredProfile`. Products that do not adopt the set see no change.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Kit adds `@kit/instructions` selection and admission pins (go-silex/unkillable-kit#753)                                                          | Opt-in, in the `instructions` set. Adopters get `instruction_selection` (`0040_instruction_selection.sql`) at their next sync and apply it before deploying code that calls `readInstructionSelection`, `activateInstructionRevision`, its planned form, `admitInstructionPin`, its planned form or `resolveInstructionPin`. Pass the selection version your user confirmed; only a revision with a stored successful trial in the scope activates. Optionally guard activation with a `prepareD1BatchAssertion` precondition and record your own event with the planned form. Admit with your durable execution's stable key, ideally in the same batch as your admission write behind a `changes() <> 1` guard, and resolve that key at every step; fail the step on `pin-not-found`. Ship a new default version rather than changing the content of a recorded one. Products that do not adopt the set see no change.                                                                                                                                                                                                                                                                                                                                                                           |
| Kit adds `@kit/otel` (go-silex/unkillable-kit#654)                                                                                               | Sync opt-in `otel` schema set (`0035_otel.sql`), compose `otelDrizzleSchema` from `@kit/otel/schema`, mount `createOtelIngestApp` from `@kit/otel/hono`, and use `@kit/otel/repos` for org-scoped ingest keys (`otlp_`), queries, summaries, and retention purges. Privacy-by-default strips prompts/bodies unless an org opts in. ADR-0030 is accepted.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Kit adds `@kit/otel` traces (go-silex/unkillable-kit#838)                                                                                        | Opt-in; logs and metrics need no change. To adopt, sync `--modules core,audit,otel,otel_traces` (`0041_otel_traces.sql`), compose `otelTracesDrizzleSchema`, mount `createOtelIngestApp({ traces: true })`, read with `getOtelTrace` or `listOtelSpans`, and schedule `purgeExpiredTraces`. Spans keep a structural projection without names, messages, URLs or attributes. ADR-0030 D6.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

### Migrating a product tool registry to a declared grant class

`FlowToolDefinition.grantClass` is required and its values are `'mintable' | 'never'` (it replaces an optional `'read' | 'write' | 'external'`). Declare it for every tool in `createToolRegistry`: omission is a compile error or throws for untyped input, never a silent empty grant.

**Do not map the old value mechanically** — the old field asked what the tool does, the new one asks who may reach it:

> May any run of this Organization invoke this tool with no further policy than Module access?

`'mintable'` means yes and puts the tool in every minted Capability Grant ceiling for that Organization. `'never'` means no. A read-only tool that exposes something sensitive is `'never'`, so `'read'` → `'mintable'` is a decision to re-take per tool, not a rename. `'write'` and `'external'` were never minted, so `'never'` preserves their behaviour exactly.

A run is sealed only from the grant `mintCapabilityGrant` returned and a registry `createToolRegistry` built: a product that assembles a `CapabilityGrant` or a `ToolRegistry` by hand gets `GRANT_NOT_MINTED` / `REGISTRY_NOT_KIT_BUILT` at `createRunSnapshot`. Tests that used to write a grant literal must mint one (see `apps/example-api/src/lib/flows-dogfood.test.ts`).

---

### Whole-value bindings (Roxabi/roxabi-boilerplate-cf#232)

Only `${{ tasks.<id>.output }}` as a whole arg value. Check rejects partial bindings (`BINDING_NOT_WHOLE`) and env/secret-shaped keys (`ARG_KEY_FORBIDDEN`). `createRunSnapshot` seals derived `after` edges; stored YAML is unchanged.
The Kit driver resolves bindings from receipts, never `process.env`, before calling the Product port. Unresolved bindings fail closed as `BINDING_UNRESOLVED`.

### Sensitive tool output (Roxabi/roxabi-boilerplate-cf#231)

The row above states the marker, the default, and that `isSensitive` is wired beside `hasTool`. The flag is not sealed into the RunnerView.

## Anti-patterns (create forever-conflicts)

1. Product commits “small tweaks” to `lefthook.yml` / root `package.json` / kit workflows, or forks hooks through a tracked Lefthook local overlay
2. Product brands `example-web` instead of creating `apps/<product>-web`
3. Product puts domain types into `packages/*` without promoting via kit PR
4. Product edits `AGENTS.md` for product rules
5. `git push upstream` from product (or force-with-lease to kit)
6. Patching `packages/ui` for brand colors instead of CSS token override
7. Open-ended exceptions without `expires` / `ticket` / alternatives considered
8. Hand-copy `example-api/migrations` then domain SQL at 0009 (or rewrite `d1_migrations`) — [ADR-0008](./architecture/adr/0008-kit-schema-identity-product-compose.md)

---

## Checklist — “can I pull upstream tomorrow?”

- [ ] No uncommitted product changes on kit paths
- [ ] The sync block did not stop on `create-github-app-token`, or [CI App setup](./ci-app-setup.md#trust-and-setup) established verified inactive mode or valid active configuration and a successful mint in a separately authorized exercise
- [ ] The last upgrade changed only Product paths or took Kit updates unchanged
- [ ] The [inheritance marker](#product-file-configproductinheritancejson) records the Kit commit actually merged
- [ ] Product apps don’t import from other product apps via kit packages
- [ ] CI vars/secrets only — no forked workflow diffs
- [ ] Deny-upstream hook active (kit lefthook; no edited hook file or tracked Lefthook local overlay; GitHub write ACLs are the backstop)
- [ ] If `apps/<product>-api` exists, [sync Kit schema](./kit-schema-sync.md#happy-path-greenfield) after merge without `--modules` (retains recorded sets). Commit new `NNNN_kit_*` and the manifest. If mounting Better Auth without recorded `audit`, sync once with `--modules` naming `core`, `audit` and every recorded set.
- [ ] `@kit/auth` 1.7: module `better_auth_1_7_additive` applied before Worker deploy
- [ ] Better Auth throttle (Roxabi/roxabi-boilerplate-cf#394): mount per [§ Better Auth mount](#better-auth-mount). Catalog id `rate_limit_audit` is in the manifest, and its `productFile` is in the D1 journal before that Worker deploys
- [ ] `bun run zero-edit` green (exceptions current or empty)
- [ ] Theming via design overrides, not `packages/ui` forks

---

## Refs

| Doc                                                                                                  | Role                                                        |
| ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| [`AGENTS.md`](../../AGENTS.md)                                                                       | Kit-only constitution + consumer DENY push                  |
| [`ci-app-setup.md`](./ci-app-setup.md)                                                               | CI App; new product repo CI checklist                       |
| [`config/kit/zero-edit-zones.json`](../../config/kit/zero-edit-zones.json)                           | Protected paths + design_overrides SSoT                     |
| [`config/kit/zero-edit-exceptions.example.json`](../../config/kit/zero-edit-exceptions.example.json) | Exception schema template                                   |
| [`scripts/kit/check-zero-edit-zones.ts`](../../scripts/kit/check-zero-edit-zones.ts)                 | Gate implementation                                         |
| [ADR-0001](./architecture/adr/0001-primary-axis-packages-compose-apps.md)                            | packages compose apps                                       |
| [ADR-0008](./architecture/adr/0008-kit-schema-identity-product-compose.md)                           | Kit schema identity · compose, do not clone                 |
| [`kit-schema-sync.md`](./kit-schema-sync.md)                                                         | Product D1 sync (append-only)                               |
| [`environments.md`](./environments.md)                                                               | Git staging/main → Wrangler `--env` → isolated CF resources |
| [`playbooks/start-product.md`](./playbooks/start-product.md)                                         | Product setup through first issue                           |
