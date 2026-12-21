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

**Extra chassis** (optional): `deny-upstream` has no product-side brand builtins. Kit HEAD ships `config/kit/deny-upstream-remotes.json` with `Roxabi/roxabi-boilerplate-cf` and `go-silex/unkillable-kit`. `owner/repo` entries match the normalized remote identity (exact). Other entries stay raw URL substrings. Products inherit the kit file and never list kit HEAD. The mirror must not edit that file: kit-mode does not run the protected-path diff; a mirror patch still conflicts on every HEAD inherit. The immediate parent is already denied via the remote name `upstream`. Use `docs/product/deny-upstream.json` only for an extra private chassis. Adding a remote to kit HEAD remains a topology bug.

```bash
# Runtime (session / CI / direnv) — comma-separated, trimmed; prefer repo-unique slugs
export DENY_UPSTREAM_URL_SUBSTRINGS=my-private-chassis

# Or commit product-owned config (zero-edit free path):
# docs/product/deny-upstream.json
# { "urlSubstrings": ["my-private-chassis"] }
```

Do **not** hardcode product chassis names into kit defaults. Prefer full repo slugs (not generic tokens like `api`).

**Client-side only:** this hook is UX / footgun prevention. `LEFTHOOK=0` and `git push --no-verify` still bypass it. Real kit integrity = **GitHub write ACLs** (product has no write to boilerplate / chassis). Proof: `bun run test:deny-upstream` (`scripts/kit/test-deny-upstream.ts`).

**Misconfiguration:** a product without `inheritance.json` is treated as a kit clone (`deny-upstream` no-op). If origin is also not in `kit_origin_allowlist`, `zero-edit` fails closed (`cannot classify`). GitHub Fork of a kit repo is still **DENY**: PRs default to the kit parent and private/deletion stay coupled to that network ([`start-product.md`](#start-a-product)).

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

[ADR-0027](./architecture/adr/0027-product-omits-kit-apps.md). Declare omissions in `config/product/omitted-kit-apps.json` (`{ "version": 1, "apps": ["example-web"] }`) and delete those directories in the same commit. Eligibility is the inherited `omittable_apps`; a Product cannot grant itself an App. `kit-upgrade` prunes upstream changes to omitted Apps and resolves a lock conflict only when the Product lock change since the merge base pruned omitted-App rows. To carry an App again, restore it from the inherited commit and drop its entry in one commit. Delete an empty declaration. Do not edit `bun.lock` only to omit an App.

## Exceptions

Last resort, one kit path, in `config/product/zero-edit-exceptions.json` (template [`zero-edit-exceptions.example.json`](../../config/kit/zero-edit-exceptions.example.json)). Version 1. Required: `path`, `reason` (≥10), `owner`, `expires` (`YYYY-MM-DD`), `ticket`, `alternatives_considered` (non-empty), `why_not_alternative` (≥10). Optional `kit_pr`.

The grant day is the author date of the first-parent commit that last extended `expires` (a new entry counts; an uncommitted edit is today). Entries granted on or after `exception_expiry.effective_from` in the zones file may extend at most `exception_expiry.max_days` (90) past that day. Shortening does not re-date the grant. Past `expires` fails until the patch is removed or renewed. An exception cannot change `omittable_apps` or legitimize a stale Dependabot scan.

## Start a product

Follow the [start-product playbook](./playbooks/start-product.md) and the [day-0 generator](./playbooks/create-product-day0.md).

## Schema composition

Follow [kit schema sync](./kit-schema-sync.md).

### Better Auth mount

`createBetterAuth` disables Better Auth's limiter. Limit the mount:

1. Sync and apply `core,audit` before mounting. Without `rate_limit_buckets` (`audit`), non-exempt requests fail closed with 500. `@kit/auth` 1.7 needs catalog module `better_auth_1_7_additive` applied first (`no such column: issuer` otherwise).
2. On `/api/auth/*`, mount the App's `authorization.betterAuthMount` (from `createRequestAuthorization` in `@kit/auth/hono`) first, then `createBetterAuthHandler()` from `@kit/auth/hono`. The guard refuses Kit API-key bearers, hosted MCP claims and Impersonation sessions other than recovery on the native mount; never mount Better Auth without it. The handler 404s organization routes (`isBaOrganizationRoute`) before charging, runs `throttleBetterAuthRequest(db, { request, ip, sessionId })`, calls `auth.handler(c.req.raw)` and settles. See `apps/example-api/src/routes/auth.ts`.
3. `request` is `c.req.raw`. `ip` is `clientIp(c.req)` from `@kit/auth/repos/rate-limit`, passed as returned (`string | null`). `sessionId` returns `auth.api.getSession({ headers, query: { disableRefresh: true } })` session id, or null — never the account id, token, or a constant.
4. No side door: `auth.fetch`, direct `auth.api.*`, and other mounts do not spend a budget. A product route never sends caller input to them. A server read with the request's own headers is allowed.
5. Address deny-by-default, e-mail and session-ending sets, and `BA_THROTTLE_LIMIT` / `BA_THROTTLE_WINDOW_MS` are Kit-owned. Tighten via a Kit PR or a Cloudflare edge rule.

Settle the final response after normal handling, before returning it. Custom mounts: [settlement](../../packages/auth/README.md#better-auth-throttle). Ignoring settlement keeps the stricter address charge. `throttleBetterAuthActorRequest` is for a server-authenticated actor only; it spends `ba-auth-actor:<actorId>`, not an IP bucket.

## Git branches

- **Kit HEAD:** Kit PRs target its only branch, `main`.
- **Product trunk:** PRs land on `main`, not `staging`. The optional
  [staging pin](environments.md#staging-pin-opt-in) feeds `deploy/staging` from
  `deploy/main` directly or via an identical-tree merge. CI listens on both branches;
  do not edit `ci.yml`.

Pull kit updates from `upstream/main` into `main`. For `.dev/stack.yml`, keep the fill scalars and any `worktree.copy` additions; take kit keys for the rest.

---

## Day-1 product bootstrap (no kit file edits)

1. Create an **empty** private repo `org/<product>`, not a fork, with merge commits only. `origin` must be its URL.
2. Inherit the **immediate parent** (Roxabi → HEAD, go-silex → mirror): rename that remote to `upstream` (fetch-only) and push `main` to product `origin`. Commit `config/product/inheritance.json` on day-0 pinning that parent tip ([`start-product.md`](#start-a-product)).
3. `bun install` (prepare wires lefthook only if `core.hooksPath` is unset; its postinstall does not run with `trustedDependencies: []`, see `lefthook.yml`).
4. Copy env examples → gitignored local files only.
5. Configure a target-only **kit-ci** App and repository-scoped credentials and authorization variables, or establish verified inactive App mode and use separately authorized manual merge — see [`ci-app-setup.md`](ci-app-setup.md#trust-and-setup).
6. Choose Product terms in the root `LICENSE` ([Zones](#zones)); add apps only under
   `apps/<product>-*`. Stage their manifests, [regenerate the Product scan](#product-dependabot-configuration),
   and commit it with the Product setup.
7. If `apps/<product>-api` exists, [sync Kit schema](./kit-schema-sync.md#happy-path-greenfield).
   Fresh sync selects `core,audit` for the Better Auth throttle. Existing manifests retain
   their sets; add `audit` if absent before mounting Better Auth. Last-resort clones:
   `--adopt` immediately. Product domain SQL starts at `1000_`; prefer unique UTC
   `YYYYMMDDHHMM_<slug>.sql` prefixes to avoid parallel-branch collisions.
8. Enroll each Product App in Root and keep `bun run validate:full` green. Wire Product CI for deployment builds and Product-specific checks (see below).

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

[Root](../../AGENTS.md#root-gate) owns workspace lint, typecheck,
Knip, license, file-length, folder-size, import boundaries and coverage tests. Inherit it unchanged.

Product Apps outside Kit prefixes need `typecheck`, `test:coverage`, a
`makeCoverage` config named for the App directory with a positive measured global floor,
and a tier in `config/product/coverage-order.txt`.

Unpartitioned Apps and Packages share ~90 s estimated groups (30 s per unmeasured
Product App); each has its own receipt. Optional `config/product/coverage-partitions.txt`
declarations keep floors and isolation ([ADR-0023](testing.md#coverage)).

Root validates the full bar. Ready PRs may narrow coverage to Product workspaces
([ADR-0024](../../AGENTS.md#root-gate) D4).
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

Successful `CI` and `Product CI` completions, status events, `main`/`staging` pushes, receipt comments and authorized default-ref dispatch wake the gate, subject to guards. Other completions do not. If another check finishes last after the receipt, the PR waits for a wakeup or dispatch. A wakeup is not a verdict; see the [wakeup contract](testing/ops-model.md#merge-wakeup-contract) for qualification and recovery.

The initial scan checks admission before Product or Kit quality: an unadmitted PR has no quality verdict, not a green one. Default-ref dispatch still scans eligible open PRs, and its App mint diagnostic does not bypass quality or admission. Assess the repository's shared API capacity before rollout; see the [wakeup contract](testing/ops-model.md#merge-wakeup-contract) for cost and operator-controlled containment.

Retire a Product workflow in two PRs for the merge hold: undeclare it while keeping its file and green PR-head run, merge, then delete the file. Rename one in the same two: add the new declaration and workflow while undeclaring the old one but keeping its file; both workflows need green PR-head runs because the base/head declaration union still requires the old one; merge, then delete the old file. Those two merges do not retire the deploy obligation. Deletion is legal for `promote-deploy.ts --check` only once the undeclaring commit is what each required local `refs/remotes/origin/deploy/<branch>` snapshot names — `deploy/main`, and `deploy/staging` when that ref exists. That is a promotion onto those branches, not another merge onto `main`. The check does not fetch: a stale local ref keeps the old obligation; a missing ref is bootstrap. A malformed or unreadable deployed declaration, or a real git read failure, fails closed. This merge gate reports structured declaration/read failures. It selects the latest matching workflow path and PR-head SHA, not a particular `pull_request` event, PR base or head repository; it does not prove GitHub event delivery, Product CI wiring in a live repository, branch protection, or an atomic read-and-merge transaction.

### Inherited merge-on-green rollout and recovery

Follow the [Cloudflare deploy runbook's canonical five-stage operator procedure](./deploy-cloudflare.md#merge-on-green-consumer-rollout-and-unreadable-recovery); do not duplicate or alter its commands in a product workflow. For a consumer, its essential boundaries are:

- Each existing supported base is cut over through normal current-head independent review and green quality CI; the inheritance head is manually landed only after the all-label pause and old-job drain; the finite reset follows the landings, still paused, before enable. It never enters through the old automatic path.
- The procedure freezes all labels that the actual old workflow can consume, drains/accounts for every old gate job, resets `reviewed`, contains pending Dependabot label writers, and checks only relevant `deps-automerge` PR refs against that base's `L_base`. It then enables and fresh-dispatches on the default branch; it never replays an old gate or authorization-label run.
- An `unreadable` final red result may follow partial success and may have an API, kit-ci GitHub App permission/merge, or priority-input cause. Inspect that cause before another fresh default-branch scan; do not blindly retry candidates.

This is process-only and non-atomic; it does not prove event/ref timing, Product workflow wiring, branch protection or a live Product. Local workflow files, declaration checks and inherited configuration leave live Product infrastructure **not proved / not wired** until current repository evidence shows the workflow and its runs.

Do **not** add a kit workflow that filters product package names (it would go red on bare kit clones).  
Do **not** commit live `product-*.yml` into the **kit** repo under `.github/workflows/` — only into product repos.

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
([CI App setup](./ci-app-setup.md#reviewed-head-authorization)) before running the merge lines. Verified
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
hooks, then run `zero-edit` and local gates before pushing ([configuration](#product-dependabot-configuration)).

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

| Event                                       | Response                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Kit bumps `packageManager` (Bun)            | Workers Builds reads the inherited pin. **Pages only:** set `BUN_VERSION` to the new pin before the merge reaches the branch feeding `deploy/<branch>`; the sync block prints a reminder. On both images, start with the [TypeScript Bun guard](./deploy-cloudflare.md#4b-bun-and-node-versions), then `&& <existing build>` if any. Set `SKIP_DEPENDENCY_INSTALL=1` when the command installs, so it installs after the check. An empty Workers build command runs no check. The Bash shim stays until go-silex/unkillable-kit#308. |
| Kit bumps `actions/create-github-app-token` | The sync block in [Pulling kit upgrades](#pulling-kit-upgrades) stops before the merge. Follow [CI App setup](./ci-app-setup.md#trust-and-setup): verified empty permits separately authorized manual merge; active mode requires the target App's Client ID, valid authorization configuration and a successful mint in a separately authorized exercise; missing key or unknown state stops. A mirror that other products inherit from checks its own children before it syncs                                                     |

## Product release preparation (opt-in)

Opt in via the [workflow example](./templates/product-release-prepare.example.yml).
Product changes come only from `docs/product/CHANGELOG.md`, not Kit history.
The newest released heading needs its exact local tag on a Product commit
(with the inheritance marker) ancestral to the source. No heading means first
release, regardless of tags. Strict Kit changelogs list releases; legacy pins
link to their changelog. Publish manually.

## Organization representation (opt-in)

Apply the additive `organization_representation` and `organization_representation_confirmation`
core modules through schema sync, retaining `audit` and `rbac`. Installing them enables nothing.
Platform Impersonation V1 and its permissions stay unchanged.

Follow the [`@kit/auth` composition contract](../../packages/auth/README.md#organization-representation)
for App identity, confirmation, live admission, safe reads, inactivity and recovery.
Evaluate Product policy for the admitted subject, never the actor. Before enabling the
surface, document the Deployment's security-audit retention and compose and prove
the actor's banner and return, refusal and revocation behavior, and subject-only personal
journal access under [D15](./architecture/adr/0003-multi-tenant-rbac-modules.md).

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
| Coverage bar run order                                              | Membership is **discovered** (every workspace with a `test:coverage` script); only the risk tier is declared. Kit workspaces: `COVERAGE_*` tiers in `scripts/kit/test-coverage.ts`. Product Apps only: **`config/product/coverage-order.txt`**, one `<high\|medium\|lower> <workspace>` per line (`#` comments), read in any clone (no `inheritance.json` needed). Run order: tiers high, medium, lower; kit before product within each. A discovered workspace in neither place, a stale or duplicate entry, a Kit workspace named in the file, an unknown tier or a malformed line fails `bun run test:coverage` — no silent default tier. Self-test: `bun run test:coverage-order` | Edit `scripts/kit/test-coverage.ts`; drop `test:coverage` from a product workspace to avoid the bar; split App tests or floors by hand to fit CI ([ADR-0023](./testing.md#coverage))                                             |
| File-length / folder / import exemptions                            | Kit registers: `config/kit/*_exemptions.txt`. Product caps: `config/product/*_exemptions.txt` (optional). Helpers: `scripts/product/`. Never add files under `tools/` (ADR-0009 D2)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Edit `tools/*`; put product scripts in `tools/`                                                                                                                                                                                  |
| Slack installation and channel checks                               | Keep App guards and pass the primary D1 binding with Kit auth and Slack tables to `createSlack`. The Kit rechecks installer authority in the write. Handle `installer_authority_lost` and audit `slack.installation_refused` (`installationId: null` on a first install). For `readChannelHistory`, set `history: true` to grant and check `channels:history` and `groups:history`; it reads one page from a channel accepted by `checkChannel` for that Organization. For an internal-only send, call `checkChannelAudience` with the same Organization, generation and Slack channel immediately before each attempt. Send only on `internal_only`; no new scopes.                  | Trust an actor from the browser, copy the bot token out of `@kit/slack`, or reuse an earlier audience verdict.                                                                                                                   |

**Staging pin:** `config/product/staging-pin.json` opts into pinning `staging` from the
Deploy gate's `deploy/main` push, directly or via an identical-tree merge. Do not opt in
a staging-train or edit `staging-pin.yml`.

## Never

- Edit kit-owned paths for product config, branding, or workflow pins.
- `git push upstream` from a product clone, including with `LEFTHOOK=0`.
- Skip the inheritance marker, or pin Kit HEAD when `upstream` is a mirror.
- Commit secrets.
- Hand-copy `example-api/migrations` and put domain SQL in `0001`–`0999`.
