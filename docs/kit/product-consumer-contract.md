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

## Start a product

**Audience:** engineer spinning a greenfield product that takes this monorepo as git `upstream`.

### Architecture default — compose, do not clone

Kit SQL identity is **module id + hash**, not `example-api` `NNNN_` filenames. Normative: [ADR-0008](architecture/adr/0008-kit-schema-identity-product-compose.md) · how-to: [[Schema composition](#schema-composition)](#schema-composition).

| Do                                                                                                                                                                                                               | Do not                                                                                                                                        |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| New `apps/<product>-api` importing `@kit/*`                                                                                                                                                                      | `cp -R apps/example-api` as happy path                                                                                                        |
| [Sync Kit schema](#happy-path-greenfield) after creating the app (fresh default: `core,audit`)                                                                                                                   | Hand-copy `example-api/migrations` and then put domain SQL at 0009                                                                            |
| Product SQL from `1000_`                                                                                                                                                                                         | Reuse kit 0009–0999 for domain                                                                                                                |
| Import `createBetterAuth` from `@kit/auth/factory` + tables from `@kit/auth/schema` + env helpers from `@kit/auth`, mounted per the [Better Auth mount contract](product-consumer-contract.md#better-auth-mount) | Copy `example-api/src/lib/better-auth.ts` as the BA factory / `better-auth-schema.ts` · skip `corsAllowlist` and pass `trustedOrigins: ['*']` |
| Existing clone: freeze history, `--adopt` (no manifest yet → core,audit; other applied sets must be named or the command exits 1); later runs omit `--modules`                                                   | Rename applied files                                                                                                                          |

### Which parent to clone

Clone the **immediate** parent. From its root, classify the checkout by origin and marker:

```bash
bun --no-env-file --config=config/kit/bunfig.gates.toml scripts/kit/resolve-tree-identity.ts
```

See [remotes and deny-upstream](product-consumer-contract.md).

For a mirrored kit, clone and pin the mirror rather than the original kit HEAD. The operator determines the parent URL.

| Repo     | `inheritance.json` | Why                                                                                                                |
| -------- | ------------------ | ------------------------------------------------------------------------------------------------------------------ |
| Kit HEAD | **absent**         | kit mode                                                                                                           |
| Mirror   | **absent**         | allowlisted kit mode. A marker here is a hard error. Mirror `upstream` = HEAD and **may** push for kit contribute. |
| Product  | **required**       | product mode. `upstream` = immediate parent, push URL `no_push`.                                                   |

A product has one parent and does not add a remote to its grandparent. Kit HEAD ships `config/kit/deny-upstream-remotes.json` with `Roxabi/roxabi-boilerplate-cf`. The hook normalizes remote URLs to `owner/repo` and matches that identity exactly (HTTPS, `ssh://`, or scp-style `[user@]host:owner/repo`, with or without `.git`). Products inherit the file and do not name the grandparent. A mirror must not edit it: the edit would conflict on every HEAD sync. The product's immediate parent is already blocked by the remote name `upstream`. Mirror synchronization is an operator concern, not a product gate ([ADR-0009](architecture/adr/0009-kit-namespace-polarity-inheritance-marker.md) D4/D8).

### Day-0 checklist

**Product bootstrap uses an independent repository, not the GitHub Fork button.** This is a Product topology rule, not a restriction on copying or forking the public MIT-licensed Kit; contribution permissions are in [CONTRIBUTING](../../CONTRIBUTING.md). Polarity gates are separate: `deny-upstream` is a no-op only when `config/product/inheritance.json` is absent; `zero-edit` is product-mode whenever that marker exists and origin is **not** in `kit_origin_allowlist`. A fork named `org/<product>` plus the marker works, but remains coupled to the GitHub fork network. A fork that keeps a Kit slug without a marker fails closed (`cannot classify`). Start a Product from an empty repository so its visibility, deletion and PR destination remain independent of the Kit.

1. Create an **empty** private product repo `org/<product>` with merge commits only, so upgrades keep Kit ancestry: `gh repo edit <org>/<product> --enable-squash-merge=false --enable-rebase-merge=false`.
2. Clone the **immediate parent** into a fresh, dedicated directory, then run the [day-0 generator](#day-0-checklist). Do not use a linked worktree or the Kit checkout.

   ```bash
   git clone <immediate-parent-url> <product>
   cd <product>
   bun --no-env-file --config=config/kit/bunfig.gates.toml --no-install scripts/kit/create-product.ts <product> --origin <org>/<product> --accept-parent-origin --commit
   ```

   After successful local validation, the operator pushes `main` with `git push -u origin main`. Do **not** create or push a landing branch named `staging`.
3. The generator installs dependencies and runs normal commit hooks. Resolve any hook failure without bypassing it.
4. Copy env examples → gitignored local files only (`.dev.vars`, etc.).
   API signup defaults off; the local env example sets `ALLOW_PUBLIC_SIGNUP=true`. Unset it for invite/admin-only. Add `/sign-up` to the SPA if needed.
   `CORS_ORIGINS` is required outside `development|test` (never `*` / `null`; localhost default is local-only).
5. **CI App for merge-on-green:** configure the recommended target-only GitHub App, or an explicitly approved [shared-App owner exception](testing.md#shared-app-owner-exception), with repository-level `CI_APP_PRIVATE_KEY`, `CI_APP_ID` and all four numeric-identity `HEAD_AUTH_*` variables per [CI App setup](testing.md#trust-and-setup). On GitHub Free private, org-level Actions values do not reach private repos. If the App is verified inactive, use separately authorized manual merges; a missing key or unreadable configuration is not inactive mode.
   An App-only `main` ruleset blocks that manual path; follow its [bounded disable and restore procedure](testing.md#manual-landing-with-an-app-only-ruleset).
   Run `issue-triage init` on the product repo, after `gh repo set-default <org>/<product>` (step 2): `gh` ranks a remote named `upstream` ahead of `origin`, and without the default, init writes to the parent repo while printing `writes: 0`. It keeps the inherited contract (`contract: keep-existing`, byte-identical, so `zero-edit` stays green) and creates the eight triage labels (`size:*`, `P0-critical`…`P3-low`) from [`docs/agents/issue-tracker.md`](../agents/issue-tracker.md) § Labels. Run `--dry-run` first and require two things: `repo: <org>/<product>`, and `relabel issues: 0` — a non-zero count means init will rewrite existing issue labels (`size:m` → `size:M`, `priority:*` → `P*-*`, and it removes `ready-for-agent`), so stop if that family belongs to the product. Colours apply only to labels init creates; the `--force` block in § Labels fixes existing ones. `issue-triage` refuses a label the repo does not carry, and `dev-review` reads the review tier only from `size:`. The contract file itself is inherited unchanged (kit surface: `tool_mandated_paths` + `protected_files`); product additions go to `docs/product/issue-tracker.md`. `/feature init` leaves it untouched too. Repo resolution is tracked upstream: [roxabi-plugins#614](https://github.com/Roxabi/roxabi-plugins/issues/614).
6. Choose the Product's terms in the root `LICENSE` ([Zones](product-consumer-contract.md#zones)), then add product apps only under `apps/<product>-*`.
   The generator stages Product App manifests and configures Dependabot. For later Apps, stage
   each `package.json`, then regenerate and check:

   ```bash
   bun --no-env-file --config=config/kit/bunfig.gates.toml scripts/kit/configure-product-dependabot.ts
   bun run zero-edit
   ```

   Commit `.github/dependabot.yml`. The [bounded scan](product-consumer-contract.md)
   skips version updates for Kit names. Update those and inherited workflow pins through the Kit.
   App-only scanning does not isolate Bun mutations. Review all of `bun.lock`; use the manual route
   if the robot cannot produce a conforming Product-only diff. Keep Dependabot alerts enabled.
7. The generator syncs `core,audit` to the Product API. Later, [sync Kit schema](#happy-path-greenfield) to keep the recorded selection. For named sets see [Core vs opt-in](#core-vs-opt-in). Last-resort clones: `--adopt` immediately (refuses drifted bytes and applied files matching unselected sets). Do not copy `apps/example-api/migrations`. Product domain SQL starts at `1000_`.
8. Auth: `createBetterAuth` from `@kit/auth/factory` (per-request factory, magic-link + reset EmailPort, optional `onFirstSession`). Mount it per the [Better Auth mount contract](product-consumer-contract.md#better-auth-mount); step 7 already synced its schema sets. Env helpers (`getBetterAuthSecret`, `assertBetterAuthConfigured`, `allowPublicSignup`) from `@kit/auth`. Tables: `@kit/auth/schema`. SPA forgot/reset/change-password forms from `@kit/auth/react` (app owns routes, chrome, catalogs). See `example-api/src/lib/better-auth.ts` only as a **thin Env adapter**, not the factory. Never import `@kit/auth/react` from a Worker.
9. Keep Root and Product gates green. The generator wires Product validation from the [templates](templates).
10. Cloudflare: fill `config/kit/deploy.cf.local.toml` (gitignored) from `config/kit/deploy.cf.example.toml` with the account ID, zone and hosts. Follow the [environment and cutover protocol](deploy-cloudflare.md#environments): connect Builds/Pages to `deploy/main` or `deploy/staging`, not `main`/`staging`, and commit `config/product/deploy-gate.json` with your Product workflows.
    Set production `placement.region` near the D1 primary; confirm `served_by_colo` from a D1 read span using the [placement runbook](deploy-cloudflare.md#production-worker-placement).

### Web starters

`--web` copies `apps/starter-web`, one signed-in page. `--web-shell` copies `apps/starter-web-shell`, a responsive `@kit/ui` shell with sign-in, Organization switcher, App-defined navigation, theme and language choices, and state pages.
Its identity lives in `src/identity/`. Shell limits: no sign-up, password recovery, invitations, Organization creation, delegated sessions or Platform Role screens; locale stays in the browser. See its [README](../../apps/starter-web-shell/README.md).
Locales: `createReactI18n` from `@kit/i18n/react`; its catalog keys set them and one hides `LocaleSwitcher`.

### Project foundations and first issue

1. Decide the authentication surfaces (session cookie or `sk_`), and choose organization modules and roles if the product is multi-tenant ([ADR-0003](architecture/adr/0003-multi-tenant-rbac-modules.md)).
2. Compose `@kit/ui` in `apps/<product>-web`; see the [theme recipe](../../packages/ui/README.md#product-theme-recipe). Inventory Product App environment variables for API and UI.
3. Capture the product brief in `docs/product/*`, then open the tracker and GitHub issues.
   The product agent entry point is `docs/product/AGENTS.md`; the kit `AGENTS.md` routes agents to it when present.
4. Implement under `apps/<product>-*` and Product workflows. For APIs, [sync Kit schema](#happy-path-greenfield) to keep recorded sets; Kit `validate:full` does not check the Product manifest. If Better Auth is mounted without `audit`, run once with `--modules` naming `core`, `audit` and every recorded set (see [mount contract](product-consumer-contract.md#better-auth-mount)).
5. After the last change, run Product validation manually if Product apps exist; keep it green. Push with the installed hook to run the Root gates; open the PR against Product `main`, not a `staging` landing branch.

Land shared kit fixes on a kit clone; products receive them by fetching and merging their immediate `upstream`.

### Stack map

Inherit [`.dev/stack.yml`](../../.dev/stack.yml), then fill the values below so they differ from the Kit's. The file is [Product-owned](https://github.com/Roxabi/roxabi-boilerplate-cf/issues/260), without a zero-edit exception: `check-stack-contract` compares values, not filesystem existence or bytes.

- `name`
- `backend.path` — `apps/<product>-api`
- `frontend` — `frontend.path` as `apps/<product>-web`, or replace the block with [`frontend: null`](https://github.com/Roxabi/roxabi-boilerplate-cf/issues/591) for an API-only Product
- `release.component`

On `git merge upstream/main`, keep those values (including `frontend: null`) and any
`worktree.copy` additions; take Kit keys for everything else.

`landing.mode` is inherited (`merge-on-green`). Override it to `native` only when the product is on native branch protection. `check-stack-contract` rejects any `landing.required_checks` (`merge-on-green.yml` owns the list) and any `bun.*version` key.

`release.model` is inherited `trunk`. `/feature` bases on `main`. `/promote` with no ref named `staging` is `trunk_mode`: it does not apply; a release is an annotated tag, not a promote. A staging **environment** is optional and is not a PR base: fast-forward a pin named `staging` from `main`, and the Deploy gate (`SOURCE_BRANCH=staging`) moves `deploy/staging`. That pin must be a ref named `staging` — `promote-deploy.ts` sets `target = deploy/${source}`, so `deploy/staging` is not fed from `main` directly. omp-build `/promote` preflight treats any `refs/heads/staging` or `origin/staging` under trunk as `trunk_promote_pr` (opens a staging→main PR, never tags). It cannot tell that pin from a landing branch. Gap, not fixed here: [roxabi-plugins](https://github.com/Roxabi/roxabi-plugins) `plugins/omp-build/skills/promote/preflight.sh`. Do not create the pin unless you want that behaviour.

When keeping release notes, consider [opting in to Product release preparation](product-consumer-contract.md).

### Core vs opt-in

Day-0 default is `core,audit`: the Better Auth throttle needs `rate_limit_buckets`, which ships in `audit`, and without it every non-exempt Better Auth request returns 500. A Product not mounting Better Auth may explicitly select `--modules core`. Adding any other set is an explicit operator decision. A later run with `--modules` omitted retains recorded sets and appends their new catalog ids; it does not silently add `audit` to existing selections.

| Default Day-0                                                                                                     | Opt-in (named)                                                                                                                               |
| ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Auth (`@kit/auth` / `createBetterAuth`), default schema sync (`core,audit`), UI primitives, zero-edit marker, env | tasks (`@kit/tasks`), comments (`@kit/comments`), flows (`@kit/flows`), notifications (`@kit/notifications`), MCP product tools (`@kit/mcp`) |

Every command below names `audit`. Keep it when mounting Better Auth or composing Notifications administration writes; omit it only when neither requires the audit tables.

| Module            | Package                                                 | ADR / anchor                                                                | Compose                                                                                                                                            | Lives in                                                                       |
| ----------------- | ------------------------------------------------------- | --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| tasks             | `@kit/tasks`                                            | ADR-0007 (retired)                                                          | [Sync](#schema-composition) with `--modules core,audit,tasks`                                                                                      | `apps/<product>-api`                                                           |
| comments          | `@kit/comments`                                         | ADR-0007 (retired)                                                          | no catalog set `comments`; D1 is set `tasks` (id `tasks_comments`) — same `--modules core,audit,tasks` as above                                    | `apps/<product>-api`                                                           |
| flows             | `@kit/flows`                                            | [ADR-0005](architecture/adr/0005-flows-platform-agentic-workflows.md)       | [Sync](#schema-composition) with `--modules core,audit,flows`                                                                                      | `apps/<product>-api`                                                           |
| notifications     | `@kit/notifications/schema`, `@kit/notifications/repos` | [ADR-0019](architecture/adr/0019-notifications-rules-inbox-and-delivery.md) | [Sync](#schema-composition) with `--modules core,audit,notifications`; compose `notificationsDrizzleSchema`; administration writes require `audit` | `apps/<product>-api`; a schema set, not a governed Module                      |
| MCP product tools | `@kit/mcp`                                              | [`packages/mcp`](../../packages/mcp/README.md)                              | no SQL set; import `createToolCatalogue` from `@kit/mcp`                                                                                           | the Worker that serves MCP                                                     |
| Remote MCP AS     | `@kit/mcp/hosted`                                       | [ADR-0015](architecture/adr/0015-mcp-remote-oauth-worker.md)                | `createHostedMcpWorker`; declare the optional peers                                                                                                | dedicated `apps/<product>-mcp` **or** the product Worker through `fallthrough` |

#### Remote MCP OAuth (compose, do not fork)

Compose hosted Streamable HTTP and the Worker authorization server ([ADR-0015](architecture/adr/0015-mcp-remote-oauth-worker.md)):

1. Use `createHostedMcpWorker` from `@kit/mcp/hosted`; do not fork `OAuthProvider`. If a dedicated MCP Worker shares the enrolled API workspace, [declare its non-issuer config](architecture/adr/0026-request-authorization-kit-core.md).
2. Plug `McpIdentityPort` (Kit dogfood = Better Auth identity ticket). Its function form and `apiBaseUrl(env, request)` receive no `OAUTH_PROVIDER`; the port resolves identity, never mints. Register tools per authenticated `/mcp` request with `register(server, { identity })`.
3. Use optional `fallthrough` only for trusted product routes in the same Worker. It is not a sandbox or authorization point; it receives an env without `OAUTH_PROVIDER` and unchanged `ctx`. Omit it for `404`. The shell answers `fetch` only: export `{ ...productWorker, fetch: hosted.fetch }` to preserve `queue` and `scheduled`. Co-location puts consent on the product origin, where any script (XSS, user content, third-party script) can approve it for the signed-in user; an origin serving user content or third-party script uses the dedicated Worker instead.
4. Keep `/mcp` (including its prefix), `/authorize`, `/token`, `/register`, and `/.well-known/oauth-*` out of `fallthrough`; their encoded, trailing-slash, and doubled-slash forms are also reserved. Exclude all of them from Cloudflare Access.
5. Bind `OAUTH_KV`; deployed composes set `ENVIRONMENT=production` or `staging` and `MCP_PUBLIC_URL` to their public https origin (MCP at `<origin>/mcp`); CIMD needs `global_fetch_strictly_public` as its SSRF guard. Unset `ENVIRONMENT` plus a loopback-looking URL activates development DCR and `demo-loopback` policy; unset `MCP_PUBLIC_URL` serves OAuth only on a loopback development host.

Do not put Workspace client ids in kit secrets. FastMCP `GoogleProvider` is not the MCP resource AS.

`@kit/tasks` and `@kit/comments` are **incubating** and usable by products (ADR-0007 D6 / package.json). Their schemas and repositories are delivered, and Example App dogfoods them through `example-api` and `example-web`; migration files exist, but their application to any particular database is deployment-specific. Promotion remains separate: it requires a stable schema, a green example, and a first real product compose. ADR presence ≠ promotion.

Catalog sets without a package boundary are SQL only: `audit` is in the fresh default, while `rbac` and `demo` require explicit selection. `audit` is required for a Product that mounts Better Auth. Sync several at once with a comma list including `core` and every recorded set; `--modules all` takes every set that exists at that run and records them.

### Contract

- Zero-edit + remotes: [`docs/kit/product-consumer-contract.md`](product-consumer-contract.md)
- Org map / which URL is kit parent: **operator SSoT** (outside this repo)
- CF account / zone for deploy: **local** `deploy.cf.local.toml` (not kit defaults)

### Never

- Bootstrap a Product through the GitHub **Fork** button (fork network, not polarity); this does not forbid public contribution forks
- Skip `config/product/inheritance.json` on day-0
- Pin a HEAD SHA when `upstream` is the mirror (or the reverse)
- Add a remote from a product to kit HEAD. The product talks only to its immediate parent.
- Edit kit-owned paths for product config
- `git push upstream` from a product clone
- Commit secrets
- Point wrangler `migrations_dir` at `packages/*/migrations` (not the apply path; journal is `apps/<api>/migrations`)

## Day-0 checklist

Run in the [fresh dedicated clone](#start-a-product) after an operator creates the empty
Product repository. The generator only changes that clone; first push and deployment are manual.

```bash
bun --no-env-file --config=config/kit/bunfig.gates.toml --no-install scripts/kit/create-product.ts <name> \
  --origin <owner>/<repo> --accept-parent-origin --commit [--web | --web-shell] [--mcp] [--skip-gh-default]
```

`<name>` is a lowercase slug beginning with a letter, at most 39 characters, using letters, digits and hyphens, with no trailing hyphen. `--origin` identifies the Product, not an allowlisted Kit parent. `--accept-parent-origin` authorizes treating the current parent origin as a disposable clone; `--commit` authorizes two local commits with normal hooks and the existing Git identity. `--web` adds a web App, `--web-shell` one with a [shell](#web-starters). `--mcp` adds a Product-owned stdio App using `@kit/mcp` and `fastmcp`, with ping and whoami; hosted OAuth is a separate [composition decision](#core-vs-opt-in).

### Preflight

Run at the clone root, with a clean tree, no merge in progress, and a single independent worktree: the Git directory and common directory must coincide and `git worktree list --porcelain` must list only that worktree. The only remote must be `origin`, pointing to an allowlisted immediate parent. The inheritance marker and generated destinations must not already exist; required starters must be present. Generated paths for the selected options are checked against the canonical protected-zone inventory at path-component boundaries. The generator refuses an already-rewired Product and does not resume partial runs. Preflight failures leave the clone untouched.

### Generated setup

1. The generator records the inherited parent tip, renames `origin` to `upstream`, adds the Product `origin` using the parent's HTTPS or SSH scheme, and sets the `upstream` push URL to `no_push`.
2. Normally it runs `gh repo set-default origin` and verifies the selected identity. This configures the local default and uses an authenticated read-only GitHub lookup; the empty Product repository must already exist and be visible. With `--skip-gh-default`, for fixtures and documentation, it skips this and reports that the `gh` default repository is **not configured**. Before any `issue-triage` write, configure and verify the real Product default.
3. It commits `config/product/inheritance.json` with the parent tip and the Product `.dev/stack.yml` values as `chore(product): pin kit inheritance`. The stack contains the Product API path, release component, optional web path or `frontend: null`, and the API `.dev.vars` worktree copy entry.
4. It copies `apps/starter-api` to `apps/<name>-api`, adapting package, Worker, D1, manifest, README and coverage identities while preserving migration bytes. `--web` likewise adapts `apps/starter-web`, `--web-shell` `apps/starter-web-shell`; `--mcp` creates the stdio App. Packages are named `@kit/<name>-<api|web|mcp>`. The API syncs the `core,audit` schema sets.
5. It materializes Product validation, CI, deploy-gate, agent entry point and coverage ordering from Kit templates, installs dependencies, stages App manifests, configures Dependabot and runs `zero-edit`. It commits the resulting Apps and wiring as `chore(product): bootstrap <name> apps`.
6. It runs `bun run validate:full` and `bash scripts/product/validate.sh`. Both must pass. It never creates a GitHub repository, pushes, deploys, runs `issue-triage`, or changes Git user identity.

### Failures and handoff

A failed `gh` lookup leaves the rewritten remotes in place. Ensure the Product repository exists and authentication can resolve it; run `gh repo set-default origin` and verify `gh repo set-default --view` equals the Product identity. The generator does not resume that partial state: finish the remaining setup manually or start again in a fresh clone. A failure after the first commit preserves that commit and the working tree for fix-forward; hook, Dependabot, zero-edit and validation failures are not bypassed. Do not reset or clean away partial work to recover.

After successful validation, the operator pushes `main`, configures the CI App, runs `issue-triage init --dry-run` and checks its target and relabel count before any write, chooses Product license terms, and performs Cloudflare configuration and cutover. Details and safeguards are in the [operator checklist](#day-0-checklist).

### Generator proof

Kit maintainers run `bun run smoke:create-product` from a committed Kit checkout to exercise fresh-clone Product combinations and generated-output dogfood. Pass `--real-origin <owner>/<repo>` for the authenticated, read-only GitHub default-repository proof against an existing repository. The default fictitious origin skips that proof and does not configure a `gh` default. This outer smoke is separate from `validate:full` because each generated Product runs that gate.

## Schema composition

**Normative:** [ADR-0008](./architecture/adr/0008-kit-schema-identity-product-compose.md).  
**Catalog (kit):** `config/kit/kit-schema-modules.json`.  
**Manifest (product, allowed new file):** `apps/<product>-api/kit-schema-manifest.json`.

### Source bytes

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
install [default-off Organization representation](product-consumer-contract.md)
without changing V1 storage.

The opt-in `oidc_provider` set adds OAuth/JWT tables; the migration stores bytes without encrypting them. See [encryption](../../packages/auth/README.md).

The opt-in `login_addresses` set has two modules: 0036 fails on a normalized collision or non-ASCII address, so run its [adoption check](../../packages/auth/README.md) first; 0037 creates the empty request table.

### Happy path (greenfield)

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

### Existing clone (already copied example-api)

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

### Last-resort `cp -R apps/example-api`

If you cloned the dogfood app: run `--adopt` **immediately**, then follow the existing-clone rules. This is not day-0.

### Check

`--check` prints the plan without writing: 0 if sync would not write, 2 if it would,
1 on refusal. It proves files, not applied migrations. The
[validate template](./templates/product-validate.example.sh) runs it.

### Fail-closed (script)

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

### Manifest

Product-owned: see [`templates/kit-schema-manifest.example.json`](./templates/kit-schema-manifest.example.json).
Keys: `version`, `app`, `sets`, `modules.<id>.kitSha256`, `modules.<id>.productFile`.
`sets` records the fresh default, `--modules`, and `--adopt`. If absent, it is migrated
once from recorded ids and canonical `-- kit-schema:` headers. `kitSha256` hashes
**Kit source bytes**, not the headed Product copy. Never dual-edit the catalog in a Product.

### Not this doc

- Code glue: import `createBetterAuth` from `@kit/auth/factory` (ADR-0008 **D6**). Do not copy `example-api/src/lib/better-auth.ts` as the factory.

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
  [staging pin](deploy-cloudflare.md#staging-pin-opt-in) feeds `deploy/staging` from
  `deploy/main` directly or via an identical-tree merge. CI listens on both branches;
  do not edit `ci.yml`.

Pull kit updates from `upstream/main` into `main`. For `.dev/stack.yml`, keep the fill scalars and any `worktree.copy` additions; take kit keys for the rest.

---

## Day-1 product bootstrap (no kit file edits)

1. Create an **empty** private repo `org/<product>`, not a fork, with merge commits only. `origin` must be its URL.
2. Inherit the **immediate parent** (Roxabi → HEAD, go-silex → mirror): rename that remote to `upstream` (fetch-only) and push `main` to product `origin`. Commit `config/product/inheritance.json` on day-0 pinning that parent tip ([`start-product.md`](#start-a-product)).
3. `bun install` (prepare wires lefthook only if `core.hooksPath` is unset; its postinstall does not run with `trustedDependencies: []`, see `lefthook.yml`).
4. Copy env examples → gitignored local files only.
5. Configure a target-only **kit-ci** App and repository-scoped credentials and authorization variables, or establish verified inactive App mode and use separately authorized manual merge — see [`ci-app-setup.md`](testing.md#trust-and-setup).
6. Choose Product terms in the root `LICENSE` ([Zones](#zones)); add apps only under
   `apps/<product>-*`. Stage their manifests, [regenerate the Product scan](#product-dependabot),
   and commit it with the Product setup.
7. If `apps/<product>-api` exists, [sync Kit schema](#happy-path-greenfield).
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

The [start checklist](#day-0-checklist) requires Product CI:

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

Successful `CI` and `Product CI` completions, status events, `main`/`staging` pushes, receipt comments and authorized default-ref dispatch wake the gate, subject to guards. Other completions do not. If another check finishes last after the receipt, the PR waits for a wakeup or dispatch. A wakeup is not a verdict; see the [wakeup contract](testing.md#merge-wakeup-contract) for qualification and recovery.

The initial scan checks admission before Product or Kit quality: an unadmitted PR has no quality verdict, not a green one. Default-ref dispatch still scans eligible open PRs, and its App mint diagnostic does not bypass quality or admission. Assess the repository's shared API capacity before rollout; see the [wakeup contract](testing.md#merge-wakeup-contract) for cost and operator-controlled containment.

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

| Event                                       | Response                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Kit bumps `packageManager` (Bun)            | Workers Builds reads the inherited pin. **Pages only:** set `BUN_VERSION` to the new pin before the merge reaches the branch feeding `deploy/<branch>`; the sync block prints a reminder. On both images, start with the [TypeScript Bun guard](./deploy-cloudflare.md#4b-bun-and-node-versions), then `&& <existing build>` if any. Set `SKIP_DEPENDENCY_INSTALL=1` when the command installs, so it installs after the check. An empty Workers build command runs no check. The Bash shim stays until go-silex/unkillable-kit#308. |
| Kit bumps `actions/create-github-app-token` | The sync block in [Pulling kit upgrades](#pulling-kit-upgrades) stops before the merge. Follow [CI App setup](./testing.md#trust-and-setup): verified empty permits separately authorized manual merge; active mode requires the target App's Client ID, valid authorization configuration and a successful mint in a separately authorized exercise; missing key or unknown state stops. A mirror that other products inherit from checks its own children before it syncs                                                          |

## Never

- Edit kit-owned paths for product config, branding, or workflow pins.
- `git push upstream` from a product clone, including with `LEFTHOOK=0`.
- Skip the inheritance marker, or pin Kit HEAD when `upstream` is a mirror.
- Commit secrets.
- Hand-copy `example-api/migrations` and put domain SQL in `0001`–`0999`.
