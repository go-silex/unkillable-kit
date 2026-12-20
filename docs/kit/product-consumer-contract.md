# Product consumer contract — zero-edit upstream

A product takes this kit as fetch-only `upstream` and must not diverge on kit-owned paths. Which URL is the immediate parent is operator topology. Gates care that the product does not dual-edit kit paths and does not push upstream.

## Clone roles

```bash
bun --no-env-file --config=config/kit/bunfig.gates.toml scripts/kit/resolve-tree-identity.ts
```

| Checkout | `config/product/inheritance.json` | Role                                                                                        |
| -------- | --------------------------------- | ------------------------------------------------------------------------------------------- |
| Kit HEAD | absent                            | Kit mode. Allowlisted origin.                                                               |
| Mirror   | absent                            | Allowlisted kit mode. A marker is a hard error. Mirror `upstream` is Kit HEAD and may push. |
| Product  | required                          | Product mode. `upstream` is the immediate parent; push URL `no_push`.                       |

A product has one parent and does not add a remote to its grandparent. Pin the parent you actually merged: a product of a mirror pins the mirror tip, not Kit HEAD. `upstreamCommit` is a full SHA, an ancestor of `HEAD`, and must not descend from the commit that introduced the marker. Shallow clones fail closed. There is no `ZERO_EDIT_BASE_REF`. `ZERO_EDIT_MODE` is harness-only.

## Remotes and deny-upstream

```bash
git remote set-url --push upstream no_push
# never: git push upstream
```

| Remote     | Role                                                 |
| ---------- | ---------------------------------------------------- |
| `origin`   | Product repo. The only push target.                  |
| `upstream` | Immediate parent. Fetch-only when the marker exists. |

Without the marker, `scripts/kit/deny-upstream-push.ts` is a no-op. With it, the hook denies remote name `upstream` and any URL on the denylist. Kit ships [`config/kit/deny-upstream-remotes.json`](../../config/kit/deny-upstream-remotes.json) (`Roxabi/roxabi-boilerplate-cf`, `go-silex/unkillable-kit`). `owner/repo` entries match the normalized identity exactly. Products inherit that file and never list Kit HEAD. Extra private chassis only: `DENY_UPSTREAM_URL_SUBSTRINGS` (comma-separated) or `docs/product/deny-upstream.json` with `{ "urlSubstrings": ["my-private-chassis"] }`. Prefer repo-unique slugs.

The hook is client-side. `LEFTHOOK=0` and `--no-verify` bypass it. Integrity is GitHub write ACLs. Proof: `bun run test:deny-upstream`.

Do not bootstrap through the GitHub Fork button. That does not forbid a public contribution fork ([CONTRIBUTING](../../CONTRIBUTING.md)).

## Zones

[`config/kit/zero-edit-zones.json`](../../config/kit/zero-edit-zones.json) is the inventory. Do not copy it. `protected_prefixes` and `protected_files` are kit-owned. `apps/<name>/` entries of `protected_prefixes` are the Kit Apps. Every other `apps/<product>-{api,web,mcp}/` tree is product-owned. Under `{config,scripts,docs}` only `*/product/` is product-owned, plus `tool_mandated_paths`. Workflows are kit-owned unless the filename starts with `product-`; an unclassified workflow fails the gate. Do not create `.github/dependabot.yaml`.

Product-owned, not byte-locked:

- Root `LICENSE`. On upgrade, restore pre-merge presence and bytes. Term changes are a separate commit.
- `.dev/stack.yml`. Fill `name`, `backend.path` (`apps/<product>-api`), `release.component` (not `roxabi-boilerplate-cf` or `unkillable-kit`), and `frontend.path` or a whole-block `frontend: null`. Add `worktree.copy` for `apps/<product>-api/.dev.vars` (and `.env`). On merge, keep those fills and `worktree.copy` additions; take Kit keys otherwise. Keep `release.model: trunk` and `landing.mode: merge-on-green` (`native` only on native branch protection). `landing.required_checks` and `bun.*version` are rejected. `bun run stack-contract:check`.
- `config/product/inheritance.json`: `{ "version": 1, "upstreamCommit": "<40-hex>" }`.
- `docs/product/*`, product app READMEs, `config/product/file_exemptions.txt` (paths only under `apps/<product>-{api,web,mcp}/`).
- `.github/workflows/product-*.yml` and generated `.github/dependabot.yml`.

```bash
bun run zero-edit
```

Product mode diffs `HEAD` plus the dirty tree against `upstreamCommit`. Kit mode checks config only. The base is self-declared; the checker refuses a base that is the product's own history. It is a guard-rail, not tamper-proof provenance.

Design overrides need no exception: import `@kit/ui` and redeclare tokens in `apps/<product>-web` CSS (`:root` / `.dark`). Compose primitives; do not patch `packages/ui`. Patterns are `design_overrides` in the zones file.

### Product Dependabot

Stage App manifests, then:

```bash
bun --no-env-file --config=config/kit/bunfig.gates.toml scripts/kit/configure-product-dependabot.ts
```

Commit `.github/dependabot.yml` through normal hooks before `bun run zero-edit`. The generator ignores version updates for Kit registry names; alerts stay on. Zero-edit accepts only generated bytes or inherited bytes. Keep the Product scan through upgrades; regenerate after the merge commit, not during an open merge. Review the whole `bun.lock`. Kit-shared name bumps land in the Kit first. Example: [product-dependabot.example.yml](./templates/product-dependabot.example.yml).

## Omitting Kit Apps

[ADR-0027](./architecture/adr/0027-product-omits-kit-apps.md). Declare omissions in `config/product/omitted-kit-apps.json` (`{ "version": 1, "apps": ["example-web"] }`) and delete those directories in the same commit. Eligibility is the inherited `omittable_apps`; a Product cannot grant itself an App. `kit-upgrade` prunes upstream changes to omitted Apps and resolves a lock conflict only when the Product lock change since the merge base pruned omitted-App rows. To carry an App again, restore it from the inherited commit and drop its entry in one commit. Delete an empty declaration. Do not edit `bun.lock` only to omit an App.

## Exceptions

Last resort, one kit path, in `config/product/zero-edit-exceptions.json` (template [`zero-edit-exceptions.example.json`](../../config/kit/zero-edit-exceptions.example.json)). Version 1. Required: `path`, `reason` (≥10), `owner`, `expires` (`YYYY-MM-DD`), `ticket`, `alternatives_considered` (non-empty), `why_not_alternative` (≥10). Optional `kit_pr`.

The grant day is the author date of the first-parent commit that last extended `expires` (a new entry counts; an uncommitted edit is today). Entries granted on or after `exception_expiry.effective_from` in the zones file may extend at most `exception_expiry.max_days` (90) past that day. Shortening does not re-date the grant. Past `expires` fails until the patch is removed or renewed. An exception cannot change `omittable_apps` or legitimize a stale Dependabot scan.

## Day-0 checklist

Independent empty repository, not the GitHub Fork button. Merge commits only: `gh repo edit <org>/<product> --enable-squash-merge=false --enable-rebase-merge=false`.

1. Clone the immediate parent into a fresh dedicated directory (not a linked worktree, not the Kit checkout). Clean tree, no merge, one worktree, sole remote `origin` on an allowlisted parent. Starters present. Marker and destinations absent.

```bash
git clone <immediate-parent-url> <product>
cd <product>
bun --no-env-file --config=config/kit/bunfig.gates.toml --no-install scripts/kit/create-product.ts <name> \
  --origin <org>/<product> --accept-parent-origin --commit [--web | --web-shell] [--mcp]
```

`<name>`: lowercase slug, starts with a letter, at most 39 characters, no edge hyphen. `--origin` is the Product, not a Kit parent. `--accept-parent-origin` and `--commit` are required (two local commits, normal hooks, existing Git identity). `--web` copies `apps/starter-web`; `--web-shell` copies `apps/starter-web-shell` ([README](../../apps/starter-web-shell/README.md)); `--mcp` adds a Product stdio App (`@kit/mcp`, ping and whoami). Hosted OAuth is a separate composition choice. `--skip-gh-default` is for fixtures: it does not configure `gh`.

The generator renames `origin` to `upstream`, sets push URL `no_push`, adds Product `origin`, runs `gh repo set-default origin` unless skipped, commits the marker and `.dev/stack.yml` (`chore(product): pin kit inheritance`), copies starters as `@kit/<name>-{api,web,mcp}`, syncs schema sets `core,audit`, materializes validation, CI, deploy-gate, agent entry and coverage order from [templates](./templates/), installs, configures Dependabot, runs `zero-edit`, commits `chore(product): bootstrap <name> apps`, then runs `bun run validate:full` and `bash scripts/product/validate.sh`. It does not create a GitHub repo, push, deploy, run `issue-triage`, or change Git identity.

Preflight failure leaves the clone untouched and does not resume. A failed `gh` lookup leaves rewritten remotes: fix auth, `gh repo set-default origin`, verify `gh repo set-default --view`. A failure after the first commit is fix-forward. Do not reset partial work or bypass hooks.

2. After local validation, `git push -u origin main`. Do not create a landing branch named `staging`.
3. Copy env examples to gitignored files only. Signup defaults off; the local example sets `ALLOW_PUBLIC_SIGNUP=true`. `CORS_ORIGINS` is required outside `development|test` (never `*` or `null`).
4. CI App for merge-on-green: a target-only GitHub App on the Product org (or an approved shared-App exception). Repository secret `CI_APP_PRIVATE_KEY`. Variable `CI_APP_ID` holds the App Client ID, not the numeric App ID. Variables `HEAD_AUTH_REPOSITORY_ID`, `HEAD_AUTH_OPERATOR_IDS`, `HEAD_AUTH_APP_ID`, `HEAD_AUTH_BOT_USER_ID` hold numeric identities, not logins. Do not reuse a Kit org key. A verified-absent `CI_APP_ID` permits separately authorized manual merge; a missing key or partial policy is not inactive mode. See [Reviewed-head authorization](./testing.md#reviewed-head-authorization). Then `gh repo set-default <org>/<product>` and `issue-triage init` (dry-run first). Without the default, `gh` prefers `upstream` and init writes to the parent.
5. Choose root `LICENSE` terms. Later Apps: stage each `package.json`, regenerate Dependabot, `bun run zero-edit`.
6. Cloudflare: fill gitignored `config/kit/deploy.cf.local.toml` from [`deploy.cf.example.toml`](../../config/kit/deploy.cf.example.toml). Connect Builds/Pages to `deploy/main` or `deploy/staging`, not `main`/`staging`. Commit `config/product/deploy-gate.json`. Cutover: [deploy-cloudflare.md](./deploy-cloudflare.md).

Kit maintainers: `bun run smoke:create-product` from a committed Kit checkout. `--real-origin <owner>/<repo>` proves the read-only GitHub default. The smoke is separate from `validate:full`.

## Schema composition

Normative: [ADR-0008](./architecture/adr/0008-kit-schema-identity-product-compose.md). Catalog: `config/kit/kit-schema-modules.json`. Manifest: `apps/<product>-api/kit-schema-manifest.json` ([example](./templates/kit-schema-manifest.example.json)). Identity is module `id` + `kitSha256` of `packages/db/kit-schema/*`, not example-api filenames. Wrangler applies `apps/<api>/migrations` only. Never point `migrations_dir` at `packages/`.

```bash
bun --no-env-file --config=config/kit/bunfig.gates.toml --no-install scripts/kit/kit-schema-sync.ts --app apps/<product>-api
# opt-in: --modules core,audit,rbac    or    --modules all
# plan only: --check   (0 = no write, 2 = would write, 1 = refusal)
# existing copied journal: --adopt
```

No `--modules`: a fresh app selects and records `core,audit`; an existing manifest selects `core` plus recorded `sets` and does not add `audit` on upgrade. Name `core` and every recorded set to add one. A single non-core set exits 1 while a recorded set still has missing ids. `--adopt` matches selected modules by bytes and does not append. Unclaimed files of another set exit 1 and print `run without --adopt: --modules core,<sets>`. Append later without `--adopt`. New product SQL starts at `1000_` or `YYYYMMDDHHMM_<slug>.sql`. Never rename applied files, rewrite `d1_migrations`, or fill gaps in `0001`–`0999`. Do not `cp -R apps/example-api` on day 0; if you did, `--adopt` immediately. Import `createBetterAuth` from `@kit/auth/factory`. Do not copy `apps/example-api/src/lib/better-auth.ts`. Never `trustedOrigins: ['*']`.

Root `db:migrate` / `db:seed` target `example-api` only. Product: `cd apps/<product>-api && bun run db:migrate`.

### Better Auth mount

`createBetterAuth` disables Better Auth's limiter. Limit the mount:

1. Sync and apply `core,audit` before mounting. Without `rate_limit_buckets` (`audit`), non-exempt requests fail closed with 500. `@kit/auth` 1.7 needs catalog module `better_auth_1_7_additive` applied first (`no such column: issuer` otherwise).
2. On `/api/auth/*`, mount the App's `authorization.betterAuthMount` (from `createRequestAuthorization` in `@kit/auth/hono`) first, then `createBetterAuthHandler()` from `@kit/auth/hono`. The guard refuses Kit API-key bearers, hosted MCP claims and Impersonation sessions other than recovery on the native mount; never mount Better Auth without it. The handler 404s organization routes (`isBaOrganizationRoute`) before charging, runs `throttleBetterAuthRequest(db, { request, ip, sessionId })`, calls `auth.handler(c.req.raw)` and settles. See `apps/example-api/src/routes/auth.ts`.
3. `request` is `c.req.raw`. `ip` is `clientIp(c.req)` from `@kit/auth/repos/rate-limit`, passed as returned (`string | null`). `sessionId` returns `auth.api.getSession({ headers, query: { disableRefresh: true } })` session id, or null — never the account id, token, or a constant.
4. No side door: `auth.fetch`, direct `auth.api.*`, and other mounts do not spend a budget. A product route never sends caller input to them. A server read with the request's own headers is allowed.
5. Address deny-by-default, e-mail and session-ending sets, and `BA_THROTTLE_LIMIT` / `BA_THROTTLE_WINDOW_MS` are Kit-owned. Tighten via a Kit PR or a Cloudflare edge rule.

Settle the final response after normal handling, before returning it. Custom mounts: [settlement](../../packages/auth/README.md#better-auth-throttle). Ignoring settlement keeps the stricter address charge. `throttleBetterAuthActorRequest` is for a server-authenticated actor only; it spends `ba-auth-actor:<actorId>`, not an IP bucket.

## Product validate and CI

Copy, do not run from kit CI. The workflow name `Product CI` is what merge-on-green requires.

- [product-ci.example.yml](./templates/product-ci.example.yml) → `.github/workflows/product-ci.yml` (`product-validate` runs `bash scripts/product/validate.sh`; keep `fetch-depth: 0`).
- [product-validate.example.sh](./templates/product-validate.example.sh) → `scripts/product/validate.sh`. It runs `release-prepare.ts --check-changelog --product`, schema `--check` with `KIT_SCHEMA_CATALOG` unset, a Vite build when a web app exists, and Wrangler `--dry-run` per named env. It does not rerun `zero-edit` or `deploy-gate:check`.
- Optional notes: [product-release-prepare.example.yml](./templates/product-release-prepare.example.yml). Notes come only from `docs/product/CHANGELOG.md`.

PRs land on `main`, not `staging`. Do not edit `ci.yml`. Optional staging pin: `config/product/staging-pin.json` `{"enabled": true}` plus `HEAD_AUTH_BOT_USER_ID`. Not a staging-train. See [deploy-cloudflare.md](./deploy-cloudflare.md).

## Pulling kit upgrades

```bash
bun run kit-upgrade
```

The script requires a clean Product clone, refuses an open merge, and never pushes:

1. Fetch `upstream`; exit if current. Report a `packageManager` move and stop at a new App token pin.
2. Open the merge, prune omitted Apps, restore the root `LICENSE`, and record the Kit tip.
3. Stage `bun.lock` and the marker. Frozen-install (`--minimum-release-age 0`), unset
   `LOCK_RANGES_ROOT` and run `lock-ranges:check`; run `lock-provenance:check` with an omission
   declaration. Failure leaves the merge open. Ordinary-install-stable locks pass even if
   `--lockfile-only` would re-serialize.
4. Commit as `chore(kit): merge Kit <12-char tip>`, refresh the Product Dependabot scan separately
   if needed, and run `zero-edit`, deliberately refreshing any exceptions that need it.

With omissions, the merge skips rename detection and stops if a rename crosses an omitted prefix.
The ignored-file preview requires Git 2.38+ when ignored files exist and stops on a collision.
Lock conflicts resolve row by row only if no other conflict remains and the Product lock pruned
omitted-App rows; otherwise resolve by hand.

For a token pin, conflict, lock-ranges resume, or independent-lineage join, follow the applicable
lines in `scripts/kit/kit-upgrade.ts` by hand, including the preview and `LICENSE` restore. Add
`--allow-unrelated-histories` for a join.

`bun run kit-upgrade -- --check` prints notices and the cached `upstream/main` range (commits,
Kit merges, CHANGELOG pointer), without fetching or writing. At pins predating the script use
the manual block at that pin. If commitlint stops an older script, use
`git commit -m 'chore(kit): merge Kit'`, then refresh the scan and run `zero-edit`.

For a new `actions/create-github-app-token` pin, establish `CI_APP_ID` mode
([CI App setup](./testing.md#reviewed-head-authorization)) before running the merge lines. Verified
absence permits the separately authorized manual-merge path; a nonempty value requires the
installed App's Client ID, valid authorization and a successful mint in a separately authorized
exercise. A missing key or unknown state stops. Review, local gates and CI still apply.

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
hooks, then run `zero-edit` and local gates before pushing ([configuration](#product-dependabot)).

Root `LICENSE` is not a Kit zone. On conflicts, restore its pre-merge `HEAD` presence and bytes
by hand. Changes to Product terms need their own reviewed commit. Review the full shared `bun.lock`:
taking the Kit lock wholesale may erase or re-resolve Product dependencies.

If the Product build breaks after an upgrade, fix Product code or contribute the fix in Kit first.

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

## Upgrade decision rows

`kit-upgrade` stop messages name these rows.

| Event                                       | Response                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Kit bumps `packageManager` (Bun)            | Workers Builds reads the inherited pin. **Pages only:** set `BUN_VERSION` to the new pin before the merge reaches the branch feeding `deploy/<branch>`; the sync block prints a reminder. On both images, start with the [TypeScript Bun guard](./deploy-cloudflare.md#bun-and-node-versions), then `&& <existing build>` if any. Set `SKIP_DEPENDENCY_INSTALL=1` when the command installs, so it installs after the check. An empty Workers build command runs no check. The Bash shim stays until go-silex/unkillable-kit#308. |
| Kit bumps `actions/create-github-app-token` | The sync block in [Pulling kit upgrades](#pulling-kit-upgrades) stops before the merge. Follow [CI App setup](./testing.md#trust-and-setup): verified empty permits separately authorized manual merge; active mode requires the target App's Client ID, valid authorization configuration and a successful mint in a separately authorized exercise; missing key or unknown state stops. A mirror that other products inherit from checks its own children before it syncs                                                       |

## Never

- Edit kit-owned paths for product config, branding, or workflow pins.
- `git push upstream` from a product clone, including with `LEFTHOOK=0`.
- Skip the inheritance marker, or pin Kit HEAD when `upstream` is a mirror.
- Commit secrets.
- Hand-copy `example-api/migrations` and put domain SQL in `0001`–`0999`.
