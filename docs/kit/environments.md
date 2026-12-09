# Environments & deploy (local · staging · main)

**SSoT** for how **product consumers** map **git branches** → **Wrangler named envs** → **Cloudflare resources**. Kit HEAD is trunk/`main` only.

| Related                                                                    | Role                                                                             |
| -------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| This page                                                                  | Protocol — planes, isolation, git × CF, anti-patterns                            |
| [`deploy-cloudflare.md`](./deploy-cloudflare.md)                           | Kit **showcase** CD (Workers Builds / Pages from the CI-gated **`deploy/main`**) |
| [`email-cf-runbook.md`](./email-cf-runbook.md)                             | Email Sending (`cf` / allowlist)                                                 |
| [`product-consumer-contract.md`](./product-consumer-contract.md)           | Product wrangler lives only under `apps/<product>-*`                             |
| [ADR-0002](./architecture/adr/0002-session-hmac-interim-vs-better-auth.md) | Browser session = Better Auth cookies                                            |
| [ADR-0004](./architecture/adr/0004-email-transport-cf-default.md)          | Transport by environment                                                         |

**Status**

- This page is normative.
- Example API: top-level is **local**; `[env.production]` is showcase; no `[env.staging]`.
  Example Web: top-level is showcase Pages.
- Kit Git is **`main` only**. Do not create `staging` in the Kit.
- Kit API deploy uses `--env production` on CI-gated `deploy/main` only; it refuses
  `staging` and `deploy/staging` before D1 migrations.
- Product `apps/<product>-*` owns `[env.staging]` and `[env.production]` (new files,
  zero-edit). For PR targets and CD, see [§4](#4-git--wrangler--cd) and the
  Product's deployment contract.

Provisioning kit example staging is **B4**. Products do not wait — they add `[env.staging]` in **product** wrangler and **product** CD.

---

## 1. Three planes

| Plane          | `ENVIRONMENT`                       | Wrangler                   | Where it runs                              |
| -------------- | ----------------------------------- | -------------------------- | ------------------------------------------ |
| **local**      | `development` (or `test` in Vitest) | **top-level** (no `--env`) | `wrangler dev` · `.dev.vars` · local D1/R2 |
| **staging**    | `staging`                           | `--env staging`            | Named Worker + **own** D1/R2/secrets/hosts |
| **production** | `production`                        | `--env production`         | Named Worker + **own** D1/R2/secrets/hosts |

Which **git branch** triggers which `--env` is §4 (two models). Do not infer `--env` from the branch name — CD must pass `--env` explicitly.

`ENVIRONMENT` is the runtime switch (`useSecureCookie`, placeholder secrets, CORS fail-closed, email allowlist). It must match the Wrangler env: `[env.staging].vars.ENVIRONMENT = "staging"`.

Never ship `ENVIRONMENT=development` or `EMAIL_TRANSPORT=log` to a Cloudflare Worker.

---

## 2. Isolation (non-negotiable)

Staging is a **second Worker**, not a preview of production.

| Resource                   | Rule                                                                                                                                     |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Worker `name`              | Distinct (`<api>` vs `<api>-staging`)                                                                                                    |
| D1                         | Distinct `database_id` — migrate each env                                                                                                |
| R2                         | Distinct `bucket_name`                                                                                                                   |
| Secrets                    | Distinct `BETTER_AUTH_SECRET` per Worker; [check routing after each change](./deploy-verify.md#routing-after-a-worker-secret-change).    |
| Public hosts               | Distinct custom domains on the **same registrable zone** as the SPA                                                                      |
| Queues / Workflows / crons | Distinct names; staging **`crons = []`** unless a dry-run is explicit                                                                    |
| Email                      | Staging: `cf` or `resend` + `EMAIL_ALLOW_DOMAINS` + `[TEST STAGING]` ([ADR-0004](./architecture/adr/0004-email-transport-cf-default.md)) |

Same binding **names** in code (`env.DB`, `env.BUCKET`). Different Cloudflare objects behind them.

```text
[env.staging]                 [env.production]
Worker  foo-api-staging       Worker  foo-api
D1      foo-api-staging       D1      foo-api
R2      foo-api-staging       R2      foo-api
host    staging.api.example   host    api.example
```

Sharing production D1/R2 with staging **is** a prod incident. Do **not** copy `[env.production]` UUIDs into `[env.staging]`.

---

## 3. Hosts, cookies, CORS

Better Auth cookies are **host-only** `__Host-` cookies on staging/prod (`Secure` · `Path=/` · no `Domain` · `HttpOnly` · `SameSite=Lax`), so a sibling subdomain cannot set or shadow them. It can still flood the registrable domain with cookies ([ADR-0002 D9](./architecture/adr/0002-session-hmac-interim-vs-better-auth.md#d9--auth-cookies-are-__host-)).

| Do                                                                            | Do not                                                                 |
| ----------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Custom domains on one registrable zone                                        | `*.workers.dev` / `*.pages.dev` as the session pair                    |
| `workers_dev = false` and `preview_urls = false` on **product** deployed envs | Gradual versions of the **prod** Worker as “staging”                   |
| `BETTER_AUTH_URL` = public API origin of **that** env                         | Reuse prod `BETTER_AUTH_URL` on staging                                |
| `CORS_ORIGINS` = explicit SPA origin(s) of **that** env                       | Add the staging SPA origin to **production** CORS to “make login work” |
| Serve untrusted HTML from a different registrable domain                      | Serve untrusted HTML on a sibling subdomain of the product             |

Kit showcase `[env.production]` does **not** yet set `workers_dev = false` (dogfood leftover). Products must set the flags; do not copy that omission.

SPA `VITE_API_URL` is baked at **build** time. Separate staging SPA **requires** `VITE_API_URL` = that env’s `BETTER_AUTH_URL`. Defaulting to the prod API (kit `web-build.ts` does this for showcase) on a staging host + `credentials: include` writes **production** if CORS is opened.

---

## 4. Git × Wrangler × CD

- **Staging-train:** PRs land on `staging`, then `/promote` to `main`.
- **Trunk + staging pin:** PRs land on `main`; optional `staging` pins `deploy/main`.

CD builds `deploy/staging` and `deploy/main`, never `staging` or `main` directly. After
[cutover](./deploy-cloudflare.md#cutover-once-per-repository), the inherited Deploy gate
fast-forwards to the newest first-parent descendant with green CI, Secret scan and
required Product workflows (`config/product/deploy-gate.json`), and no red scan in range.

Products default to **trunk + staging pin**. Kit HEAD has neither `staging` nor opt-in;
the showcase uses `deploy/main` only until B4.

### Staging pin (opt-in)

On `main`, add Product-owned `config/product/staging-pin.json` with `{"enabled": true}`
(go-silex/unkillable-kit#281) and set `HEAD_AUTH_BOT_USER_ID` to the CI App bot's numeric
user ID. Only that bot's `deploy/main` pushes qualify before checkout; break-glass
pushes and deletions do not propagate.

No declaration skips; invalid config or missing `staging` fails. Create `staging` from
an admitted commit before opting in. Staging-trains must not opt in.

1. `staging` contains `deploy/main`: no-op.
2. `staging` is its ancestor: fast-forward.
3. Diverged, with the same merged tree as `deploy/main`: push a merge with `staging` first.
4. Conflict or a different tree: no push or PR. Admit intended changes on `main` or
   reconcile `staging` manually without rewriting history.

The pin checks `deploy/main` before minting and in the pre-push hook. A superseded
source writes nothing; an eligible promotion starts its own run. A plain push
refuses a changed or deleted `staging` tip; normal checks still gate `deploy/staging`.
Git cannot tie the two refs atomically: in the brief window between the hook check
and the server update, the pin can still push an already-admitted commit.

Re-run the latest **Staging pin** for the current promotion, if any, or wait for the next
promotion. Re-running an old run can evict a newer pending run.

GitHub loads the pushed YAML: these checks prevent accidental propagation, not a
malicious writer.

### Builds (product) — two projects, never one Worker’s “non-production”

Do not use the defaults: `npx wrangler deploy` omits `--env`; the non-production default,
`npx wrangler versions upload`, previews the same Worker with the same D1/R2.

Turn non-production builds **off** on every project:

- `<api>-staging`: `deploy/staging`, `wrangler deploy --env staging`.
- `<api>`: `deploy/main`, `wrangler deploy --env production`.
- SPA (Pages or Worker): staging on `deploy/staging`, production on `deploy/main`;
  each uses its own `BETTER_AUTH_URL` as `VITE_API_URL`.

Product deploy scripts refuse other branches before migration or deploy.
Never copy `scripts/kit/cf-builds/*` to `staging`; they cannot deploy staging.

Builds start on push. Lefthook and merge-on-green are process, not CD gates.

Migrate and deploy are separate Cloudflare API calls: the running Worker sees the new schema
first. Remove schema only in the contract step of expand → deploy → contract, marked
`-- kit:contract released=<full sha of the deployed release>` and enforced by
`migrations-contract:check` ([deploy runbook](./deploy-cloudflare.md) §5b).

---

## 5. Wrangler layout (fill-in — different ids)

```toml
# Top-level = local `wrangler dev` only. Never CF-deploy this block.
name = "<api>-local"
# [[d1_databases]] / [[r2_buckets]] / [vars] → local ids only

[env.staging]
name = "<api>-staging"
workers_dev = false
preview_urls = false
[env.staging.vars]
ENVIRONMENT = "staging"
BETTER_AUTH_URL = "https://staging.api.example.com"
CORS_ORIGINS = "https://staging.app.example.com"
[[env.staging.routes]]
pattern = "staging.api.example.com"
custom_domain = true
[[env.staging.d1_databases]]
binding = "DB"
database_name = "<api>-staging"
database_id = "REPLACE_STAGING_D1"   # ≠ production id
migrations_dir = "migrations"
[[env.staging.r2_buckets]]
binding = "BUCKET"
bucket_name = "<api>-staging"
[env.staging.triggers]
crons = []

[env.production]
name = "<api>"
workers_dev = false
preview_urls = false
[env.production.vars]
ENVIRONMENT = "production"
BETTER_AUTH_URL = "https://api.example.com"
CORS_ORIGINS = "https://app.example.com"
[[env.production.d1_databases]]
binding = "DB"
database_name = "<api>"
database_id = "REPLACE_PROD_D1"      # ≠ staging id
migrations_dir = "migrations"
```

`REPLACE_*` ids come from `wrangler d1 create` **per plane**. Staging id == production id is a failed review.

Add a distinct production route and R2 binding before deploying. Follow the secret check in §2.

```bash
bunx wrangler deploy --env staging      # never omit --env for cloud
bunx wrangler deploy --env production
bunx wrangler d1 migrations apply <staging-db-name> --remote --env staging
bunx wrangler secret put BETTER_AUTH_SECRET --env staging
```

---

## 6. Product (`apps/<product>-*`)

Zero-edit: **do not** patch `apps/example-*/wrangler.toml` or `scripts/kit/cf-builds/*`.

1. New `apps/<product>-api/wrangler.toml` with **both** envs (ids from step 2).
2. `wrangler d1 create <product>-api-staging` · `wrangler r2 bucket create <product>-api-staging` (+ production pair).
3. Custom domains on the product zone. Same registrable name for API + SPA **per plane**.
4. **Two** API Workers + **two** SPA projects (or one [Worker site](./playbooks/one-worker-site.md)), Builds table in §4. **Never** `KIT_SHOWCASE_DEPLOY=1`.
5. Separate staging SPA: `VITE_API_URL` = its `BETTER_AUTH_URL`.
6. Seed staging with a staging recipe — not a production dump.
7. Account / zone: `config/kit/deploy.cf.local.toml` (gitignored).

Playbook: [`start-product.md`](./playbooks/start-product.md) · contract: [`product-consumer-contract.md`](./product-consumer-contract.md).

---

## 7. Kit showcase (dogfood)

Hosts, Worker names, and CF Builds commands: [`deploy-cloudflare.md`](./deploy-cloudflare.md) only.

Kit examples have no staging D1/R2. Do not deploy either example with `--env staging`. For Product staging, see §6.

Provisioning example staging (B4) requires named staging D1/R2, a second Worker project, and `ENVIRONMENT=staging`, never `development`. The Kit merge process requires secret scan and CI green and fresh native or manual admission with an exact-head receipt before merge-on-green; see [CI App setup](./ci-app-setup.md#reviewed-head-authorization). On GitHub Free private repositories, write access can bypass that process.

---

## 8. Anti-patterns

| Instead                                                        | Use                                                  |
| -------------------------------------------------------------- | ---------------------------------------------------- |
| Preview URL / `*.workers.dev` as the SPA↔API pair              | Custom domains, `workers_dev = false`                |
| Versions / `versions upload` of the **prod** Worker as staging | Second Worker project + `[env.staging]` + own D1/R2  |
| Copy `scripts/kit/cf-builds/*` onto git `staging`              | Product deploy command with explicit `--env staging` |
| Copy `[env.production]` UUIDs into `[env.staging]`             | `wrangler d1 create` / `r2 bucket create` per plane  |
| Default `VITE_API_URL` to prod on a staging SPA                | Required build var = staging `BETTER_AUTH_URL`       |
| Open **prod** `CORS_ORIGINS` for the staging SPA               | Staging CORS on the staging Worker only              |
| `ENVIRONMENT=development` on CF                                | Real `BETTER_AUTH_SECRET` (≥32, non-placeholder)     |
| `wrangler deploy` with no `--env`                              | `--env staging` or `--env production`                |
| Copy showcase `ALLOW_PUBLIC_SIGNUP=true`                       | Product default: unset / false                       |

---

## 9. Smoke (staging)

1. Worker `name` contains `-staging` · D1 `database_name` contains `-staging` · ids ≠ production
2. `GET {BETTER_AUTH_URL}/health` → 200 · `ENVIRONMENT` is `staging`
3. SPA `VITE_API_URL` (from the built JS) equals that `BETTER_AUTH_URL`
4. Login from the **staging** SPA origin only — cookie `Secure` + `HttpOnly` · **not** sent to prod API
5. Hard-refresh a deep SPA link
6. Staging email (if on) → allowlisted + `[TEST STAGING]`
7. Staging cron did **not** fire against production D1/R2 (`crons = []` unless dry-run)
