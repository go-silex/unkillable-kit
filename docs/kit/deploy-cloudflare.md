# Cloudflare deploy

Planes, CD, secrets, migrations, verify, email, one-Worker site, rollback. No public showcase is deployed; replace example hosts. GitHub CI (`validate:full`) plus the Deploy gate move `deploy/<branch>`. Cloudflare Builds ships. GitHub does not deploy and holds no `CLOUDFLARE_API_TOKEN`.
[ADR-0004](./architecture/adr/0004-email-transport-cf-default.md) · [product contract](./product-consumer-contract.md) · [`deploy.cf.example.toml`](../../config/kit/deploy.cf.example.toml) · [`scripts/kit/cf-builds/`](../../scripts/kit/cf-builds/)

## Planes

| Plane      | `ENVIRONMENT`                    | Wrangler              | Runs                                     |
| ---------- | -------------------------------- | --------------------- | ---------------------------------------- |
| local      | `development` (`test` in Vitest) | top-level, no `--env` | `wrangler dev`, `.dev.vars`, local D1/R2 |
| staging    | `staging`                        | `--env staging`       | Own Worker, D1, R2, secrets, hosts       |
| production | `production`                     | `--env production`    | Own Worker, D1, R2, secrets, hosts       |

CD passes `--env`. Never infer it from the branch name. `[env.<name>].vars.ENVIRONMENT` must match. Never ship `ENVIRONMENT=development` or `EMAIL_TRANSPORT=log` on a Worker.
Staging is a second Worker, not a production preview. Distinct `name` (`<api>` vs `<api>-staging`), D1 `database_id`, R2 `bucket_name`, `BETTER_AUTH_SECRET`, hosts, and queue/workflow names. Staging `crons = []` unless a dry-run is explicit. Binding names stay `DB`, `BUCKET`, `EMAIL`, `CF_VERSION_METADATA`. Sharing production D1/R2, or copying its UUIDs, is a production incident.
Sessions are host-only cookies (`HttpOnly`, `Secure` on staging/prod, `SameSite=Lax`). Custom domains on one registrable zone — not `*.workers.dev` / `*.pages.dev`. Product deployed envs set `workers_dev = false` and `preview_urls = false` (kit showcase `[env.production]` does not yet; do not copy that). `BETTER_AUTH_URL` is that env's API origin. `CORS_ORIGINS` lists that env's SPA origins only. Baked `VITE_API_URL` equals that URL. Do not open production CORS for a staging SPA.
Kit Git is `main` only. Kit deploy uses `--env production` on `deploy/main` and refuses `staging` before migrations. Products own both named envs under `apps/<product>-*`.

## Branch and deploy

CD builds `deploy/staging` and `deploy/main`, never `staging` or `main`. The Deploy gate fast-forwards `deploy/<branch>` to the newest first-parent descendant with green CI, Secret scan, and required Product workflows (`config/product/deploy-gate.json`).

- **Staging-train:** PRs land on `staging`, then `/promote` to `main`. Do not opt into the pin.
- **Trunk + staging pin (product default):** PRs land on `main`. Kit showcase is `deploy/main` only.

Two projects; non-production builds off. `<api>-staging` on `deploy/staging` with `--env staging`; `<api>` on `deploy/main` with `--env production`. Each SPA build sets `VITE_API_URL` to that plane's `BETTER_AUTH_URL`. Never `wrangler deploy` without `--env`, nor `versions upload` of the production Worker, as staging. Never copy `scripts/kit/cf-builds/*` onto git `staging`.

### "Only when CI is green"

Production branch is `deploy/main`. The gate moves it; a green CI run does not. Break-glass and superseded sources do not propagate through the pin. Inherited merge-on-green admission changes are an operator cutover: freeze labels, disable `merge-on-green.yml`, drain old jobs, land inheritance on every supported base, clear `reviewed`, then enable and dispatch a fresh default-branch scan. Never re-run a pre-cutover gate or Dependabot authorization run. Reviewed-head rules: [testing.md](./testing.md#reviewed-head-authorization). An `unreadable` red run is not proof nothing merged.

### Cutover

Earlier pushes are not replayed. Builds stay on `main` until the switch.

1. Land the gate on `main`. Wait for CI green.
2. Bootstrap a green SHA that contains `scripts/kit/promote-deploy.ts`: `git push origin <green-sha>:refs/heads/deploy/main`. Missing branch logs `Deploy gate not bootstrapped`; a deleted branch fails the gate. Products declare `config/product/deploy-gate.json` before that SHA and repeat for `deploy/staging`.
3. Set Workers Builds and Pages production branch to `deploy/main` (staging projects: `deploy/staging`), non-production builds off.
4. The next gate push must start the build. A Deploy Hook or retry does not prove the setting.
### Break-glass

`git push origin <sha>:refs/heads/deploy/main` (fast-forward), then land that SHA on `main` with a merge commit, never squash or rebase. Until `main` contains it, the gate reports `is not an ancestor` and does not overwrite the hand push. If it cannot: `git push --force-with-lease=deploy/main:<current> origin <green-main-sha>:refs/heads/deploy/main`. Laptop: checkout of `deploy/main` plus `KIT_SHOWCASE_DEPLOY=1`.
A deleted `deploy/<branch>` (`Deploy branch deleted`) is not this case. Restore the named SHA with a fast-forward push, not `--force-with-lease`.
Push refused after a green mint (`Repository not found`): recompute. `gh api repos/<owner>/<repo>/actions/workflows/deploy-gate.yml --jq .state` must be `active`. From a fresh clone of `deploy/<branch>`, `GITHUB_REPOSITORY=<owner>/<repo> SOURCE_BRANCH=<branch> bun scripts/kit/promote-deploy.ts` must print `promote=<sha>` and `target=deploy/<branch>`. Fast-forward that SHA. Non-fast-forward: stop.

### Staging pin

`config/product/staging-pin.json` on `main` is exactly `{"enabled": true}`. `HEAD_AUTH_BOT_USER_ID` is the CI App bot's numeric user id. Only that bot's `deploy/main` pushes qualify. No file skips; invalid config or missing `staging` fails. Create `staging` from an admitted commit first.

1. Contains `deploy/main`: no-op. 2. Ancestor: fast-forward. 3. Diverged, same tree: merge with `staging` first. 4. Conflict or a different tree: no push; reconcile by hand, do not rewrite history.

The pin rechecks `deploy/main` before minting and in the pre-push hook. The two refs are not atomic. Re-run the latest Staging pin for the current promotion, not an older run.

## 2. Account and secrets

No default account. Copy the example profile to gitignored `config/kit/deploy.cf.local.toml`. Required: `cf_account_id`, `cf_account_label`, `environment` (`staging`|`production`), `zone_name`, `api_hostname`, `web_hostname`, `worker_name_api`, `d1_database_name`, `d1_database_id`, `r2_bucket_name`, `cors_origins`, `better_auth_url`. No secrets in that file. `bunx wrangler whoami` must match `cf_account_id`.

```bash
export CLOUDFLARE_ACCOUNT_ID=…   # token via CLOUDFLARE_API_TOKEN; never commit it
cd apps/example-api && bunx wrangler d1 create boilerplate-api && bunx wrangler r2 bucket create boilerplate-api
printf '%s' "$(openssl rand -hex 32)" | bunx wrangler secret put BETTER_AUTH_SECRET --env production
```

`BETTER_AUTH_SECRET` is distinct per Worker, ≥32 bytes, not a placeholder. `secret put` / `delete` / `bulk`, dashboard Deploy, and `deploy --secrets-file` deploy immediately. Record the new version id; `wrangler deployments status --name <exact worker>` lists only that id at 100%. An uncached request on every live ingress must show it. A commit tag cannot separate two versions of one build. First bootstrap: no custom domain, route, workers.dev, Preview, or Version URL may serve until that check passes. `versions secret put` stages only; confirm live ids unchanged before `versions deploy`.
Showcase `[env.production]`: `ENVIRONMENT=production`, `EMAIL_TRANSPORT=cf`, onboarded `EMAIL_FROM`, `BETTER_AUTH_URL`, `CORS_ORIGINS`. Missing origins or auth URL fail outside development/test. Leave `ALLOW_PUBLIC_SIGNUP` unset unless the product opts in. First deploy creates workflow `boilerplate-api-flow-run` (Workers Paid). Set `placement.region` near the D1 primary; check `served_by_primary`.
One laptop deploy, then Builds only: `KIT_SHOWCASE_DEPLOY=1 bun run cf:showcase:deploy-api` on `deploy/main`. SPA: `VITE_API_URL=https://api.example.com bun run cf:showcase:build-web`, then `cd apps/example-web && bunx wrangler pages deploy dist --project-name=boilerplate --branch=deploy/main`.

### product / fork

Use `apps/<product>-*` wrangler and product Builds. Never `KIT_SHOWCASE_DEPLOY=1` or `cf:showcase:*`. Do not patch `apps/example-*/wrangler.toml` or `scripts/kit/cf-builds/*`. Create D1/R2 per plane. Two API Workers and two SPA projects, or one Worker site. Seed staging from a staging recipe, not a production dump.
Showcase Worker `boilerplate-api`: branch `deploy/main`; empty root; build `bun run cf:showcase:install`; deploy `bun run cf:showcase:deploy-api`; vars `KIT_SHOWCASE_DEPLOY=1`, `SKIP_DEPENDENCY_INSTALL=1`. Leave `WORKERS_CI_*` and `BUN_VERSION` unset. Set the guarded command before Save and Deploy. Token needs D1 Edit. Pages `boilerplate`: build `bun run cf:showcase:build-web`; output `apps/example-web/dist`; also `VITE_API_URL` and `BUN_VERSION` (pin, no `bun@` or `+metadata`).

```bash
bun --no-env-file --config="$ROOT/config/kit/bunfig.gates.toml" "$ROOT/scripts/kit/cf-builds/require-deploy-branch.ts" deploy || exit
sha="$(bun --no-env-file --config="$ROOT/config/kit/bunfig.gates.toml" "$ROOT/scripts/kit/cf-builds/require-deploy-sha.ts)"
bunx wrangler deploy --env production --tag "$sha"
```

Kit guards admit only `deploy/main` (`WORKERS_CI_BRANCH`, else `CF_PAGES_BRANCH`, else checkout; `refs/heads/` stripped). A staging script keeps its own `deploy/staging` check. Pass `build` to guard a build. `.sh` paths are shims.

## Bun and Node versions

Bun is `package.json#packageManager`. Workers Builds reads it; Pages needs matching `BUN_VERSION`. Node major is root `.node-version` (26); leave `NODE_VERSION` unset. `SKIP_DEPENDENCY_INSTALL=1` when the build command installs. Prefix with `bun --no-env-file --config=config/kit/bunfig.gates.toml scripts/kit/cf-builds/require-bun-version.ts`. Both forms refuse Bun older than 1.3.3. Update each Pages `BUN_VERSION` before a bump reaches that `deploy/<branch>`.

## Wrangler

Top-level is local only. Repeat `version_metadata` and `send_email` in every deployed env; not inherited. Workflow and queue names are account-scoped; staging names differ. Staging id == production id fails review.

```toml
name = "<api>-local"
[env.staging]
name = "<api>-staging"
workers_dev = false
preview_urls = false
[env.staging.vars]
ENVIRONMENT = "staging"
BETTER_AUTH_URL = "https://staging.api.example.com"
CORS_ORIGINS = "https://staging.app.example.com"
EMAIL_TRANSPORT = "cf"
EMAIL_FROM = "noreply@example.com"
[env.staging.version_metadata]
binding = "CF_VERSION_METADATA"
[[env.staging.send_email]]
name = "EMAIL"
[[env.staging.d1_databases]]
binding = "DB"
database_name = "<api>-staging"
database_id = "REPLACE_STAGING_D1"
migrations_dir = "migrations"
[[env.staging.r2_buckets]]
binding = "BUCKET"
bucket_name = "<api>-staging"
[env.staging.triggers]
crons = []
```

Repeat for `[env.production]` with distinct name, hosts, and ids. Apply remote migrations, then deploy, each with `--env`.

## 5b. Migrations

Not a transaction. Showcase deploy lists pending files, records the Time Travel bookmark, prints `bookmark:` / `pending:` and `runbook: docs/kit/deploy-cloudflare.md § 5b "Recover a migration"`, then applies and `deploy --tag`. No pending files: no block. A bad listing or missing bookmark stops before migrate.

| Failure                    | State                                         |
| -------------------------- | --------------------------------------------- |
| First pending file         | D1 unchanged; Worker old                      |
| Nth pending file           | 1…N-1 applied; Worker old on a partial schema |
| Deploy fails after migrate | D1 new, Worker old until retry or restore     |

Both succeeding still serves the old Worker on the new schema for ~12s. For `session_credential_generation`, pause across both steps ([fleet cutover](../../packages/auth/README.md#cut-over-to-v0260)).
Expand (additive; code tolerates both) → deploy → contract (destructive, later release), marked `-- kit:contract released=<full sha of the deployed release>`. `migrations-contract:check` enforces it. Pre-gate files are path+sha256 in `config/kit/migrations-contract-grandfathered.txt` or `config/product/migrations-contract-grandfathered.txt` (that owner's app paths only).

### Recover a migration

From `apps/example-api` (`bunx wrangler`). Freeze: `gh workflow disable "Deploy gate"`; cancel unfinished gate runs; stop or finish builds; `F=$(git ls-remote origin refs/heads/deploy/main | cut -f1)`. Stop if `deploy/main` moves.
Code only, if schema and data still fit the previous Worker: `bunx wrangler rollback <version-id> --env production`. Keep applied migration files. v0.26.0 → v0.25.0: [auth rollback](../../packages/auth/README.md#roll-back-to-v0250). Then step 6.
Full restore drops every D1 write after the bookmark, all tables. R2, queues, Workflow instances, and sent mail stay. Restored `AUTOINCREMENT` can be reused. Paid 30 days, Free 7; ≤10 restores / 10 minutes. Whole database only.

1. **Freeze.** Also pause and drain Better Auth. User generations: [prepare the window](../../packages/auth/README.md#reconcile-authentication-after-a-d1-restore).
2. **Bookmark.** Earliest log `bookmark:` whose `pending:` lists the first bad file. Else `d1 time-travel info boilerplate-api --env production --timestamp=<RFC3339 before the first migrating build> --json`.
3. **Roll back Workers** (and Pages) to that schema before any D1 restore. Keep auth paused.
4. **Restore.** Steps 1–3 done, export included when required. Human, TTY (no TTY skips confirmation): `d1 time-travel restore boilerplate-api --env production --bookmark=<bookmark>`. Save the undo bookmark.
5. **Journal.** `d1 execute boilerplate-api --remote --env production --command "SELECT name FROM d1_migrations ORDER BY id"` must omit restored-away files. [Reconcile generations](../../packages/auth/README.md#reconcile-authentication-after-a-d1-restore) before authenticated smoke. Verify every serving version first.
6. **Unfreeze.** Land revert (migration files included) or fix as `R`; green CI and Secret scan; `gh workflow enable "Deploy gate"`; `gh workflow run "Deploy gate" -f branch=main`. `deploy/main` must be `R` or a newer green descendant, else freeze again.
## Deploy verify

[`.github/workflows/deploy-verify.yml`](../../.github/workflows/deploy-verify.yml) checks that each listed Worker serves the promoted commit. Opt-in: `config/product/deploy-verify.json` at that commit. Absent: notice, nothing verified. Unreadable or invalid fails; no checkout fallback.

### Version tag

1. `wrangler deploy --tag <sha>`. `require-deploy-sha.ts` prints the full SHA (`cf-builds: version tag <sha>`). In Workers Builds, `WORKERS_CI_COMMIT_SHA` is 40 lowercase hex equal to `HEAD`. Elsewhere the worktree is clean, untracked included. A non-checkout is refused.
2. **Binding.** `CF_VERSION_METADATA` in every deployed env. Not inherited.
3. **Health.** Each URL returns 2xx JSON. `versionTag` is that tag, or `null`. Example: `apps/example-api/src/routes/health.ts`.
4. **Uncached.** `Cache-Control: no-store`. No cache rule on the URL.

```json
{ "timeoutMinutes": 20, "targets": { "main": ["https://api.example.com/health"], "staging": ["https://staging.api.example.com/health"] } }
```

`targets`: `main` and/or `staging`, 1–10 distinct `https` URLs (dotted host, not an IP, no credentials, fragment, or whitespace, ≤2048). Other keys fail. `timeoutMinutes` 1–60, **default 20** from promotion to alert, queue included. Poll cap 60 minutes; job stops at 75. Rounds 15s apart; request 10s, 64 KiB, no redirect. Success: one round, every target serves the SHA. Branch moved: superseded, no alert. Slack: secret `SLACK_FLINT_BOT_TOKEN` (`chat:write`), variable `SLACK_CHANNEL_BUGS_ALERT`. Missing secret warns; the failed run stays the alert. Private `Health` has no `versionTag` and does not replace a listed URL.

## Email

[ADR-0004](./architecture/adr/0004-email-transport-cf-default.md). Transactional only. Not inbound.

| `ENVIRONMENT`      | Transport                  | Notes                                                                                         |
| ------------------ | -------------------------- | --------------------------------------------------------------------------------------------- |
| development / test | `log` if unset             | Tokens redacted. Worker refuses `smtp` (`@kit/email/server` is Node-only)                     |
| staging            | `cf` or `resend` required  | Binding `EMAIL` when `cf`. Allowlist required. From `@example.com` unless `EMAIL_FROM_DOMAIN` |
| production         | `cf` (default) or `resend` | `log` fail-closed. Allowlist optional. Onboarded From                                         |

Staging subject is `[TEST STAGING]`. Unknown recipient: `EMAIL_RECIPIENT_DOMAIN_NOT_ALLOWED`, no provider call. Subdomains are not implied. `RESEND_API_KEY` only for Resend. Onboard: `npx wrangler email sending enable <domain>`, then SPF, DKIM, DMARC (`p=none` first).

## One Worker site

`createSiteFetch` (`@kit/core`, `apps/starter-api/src/worker.ts`) serves SPA and API on one origin. Separate projects stay valid.

| Request                                                           | Answer                         |
| ----------------------------------------------------------------- | ------------------------------ |
| No `ASSETS`                                                       | API, every path                |
| `/api`, `/api/*`, `/health` (any case), undecodable               | API, never assets              |
| Not `GET`/`HEAD`                                                  | JSON 405, `Allow: GET, HEAD`   |
| Built file / miss under `/assets/`                                | File, or 404 (never the shell) |
| Other miss: no final-segment dot, or `Accept` permits `text/html` | Shell (`/`)                    |
| Any other miss                                                    | 404                            |

```toml
[env.production.assets]
directory = "../<product>-web/dist"
binding = "ASSETS"
not_found_handling = "none"
run_worker_first = ["/*", "!/assets/*"]
```

`"single-page-application"` returns `index.html` 200 for a missing file. Without `run_worker_first`, `/` skips shell headers (`no-cache`, frame/referrer/content-type; `shellHeaders` wins). `!/assets/*` skips the Worker for hashed files. Build web before each deploy. Call relative `/api/...`. Set `BETTER_AUTH_URL` and `CORS_ORIGINS` to that origin (`originGuard` checks every mutation). `isApiPath` and `assetPrefix` override the defaults. No `ASSETS` block: API only, including `wrangler dev`. Hosted MCP: `fallthrough` ([ADR-0015](./architecture/adr/0015-mcp-remote-oauth-worker.md)).

## Smoke

`GET {BETTER_AUTH_URL}/health` is 200, `environment` matches, `versionTag` is the promoted SHA, `Cache-Control: no-store`. Staging name and D1 name contain `-staging`; ids differ. Cookie is `Secure` + `HttpOnly` and is not sent to the other plane. Staging mail is allowlisted and prefixed `[TEST STAGING]`.
