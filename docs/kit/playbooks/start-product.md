# Start a product from this kit

**Audience:** engineer spinning a greenfield product that takes this monorepo as git `upstream`.

A new Product does not receive the maintenance files and root commands named by `kit_only`. Do not delete Kit files by hand to imitate that. See the [consumer contract](../product-consumer-contract.md#kit-only-maintenance-tools). Optional App omission stays a separate declaration.

## Architecture default — compose, do not clone

Kit SQL identity is **module id + hash**, not `example-api` `NNNN_` filenames. Normative: [ADR-0008](../architecture/adr/0008-kit-schema-identity-product-compose.md) · how-to: [`docs/kit/kit-schema-sync.md`](../kit-schema-sync.md).

| Do                                                                                                                                                                                                                  | Do not                                                                                                                                        |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| New `apps/<product>-api` importing `@kit/*`                                                                                                                                                                         | `cp -R apps/example-api` as happy path                                                                                                        |
| [Sync Kit schema](../kit-schema-sync.md#happy-path-greenfield) after creating the app (fresh default: `core,audit`)                                                                                                 | Hand-copy `example-api/migrations` and then put domain SQL at 0009                                                                            |
| Product SQL from `1000_`                                                                                                                                                                                            | Reuse kit 0009–0999 for domain                                                                                                                |
| Import `createBetterAuth` from `@kit/auth/factory` + tables from `@kit/auth/schema` + env helpers from `@kit/auth`, mounted per the [Better Auth mount contract](../product-consumer-contract.md#better-auth-mount) | Copy `example-api/src/lib/better-auth.ts` as the BA factory / `better-auth-schema.ts` · skip `corsAllowlist` and pass `trustedOrigins: ['*']` |
| Existing clone: freeze history, `--adopt` (no manifest yet → core,audit; other applied sets must be named or the command exits 1); later runs omit `--modules`                                                      | Rename applied files                                                                                                                          |

## Which parent to clone

Clone the **immediate** parent. From its root, classify the checkout by origin and marker:

```bash
bun --no-env-file --config=config/kit/bunfig.gates.toml scripts/kit/resolve-tree-identity.ts
```

See [remotes and deny-upstream](../product-consumer-contract.md).

For a mirrored kit, clone and pin the mirror rather than the original kit HEAD. The operator determines the parent URL.

| Repo     | `inheritance.json` | Why                                                                                                                |
| -------- | ------------------ | ------------------------------------------------------------------------------------------------------------------ |
| Kit HEAD | **absent**         | kit mode                                                                                                           |
| Mirror   | **absent**         | allowlisted kit mode. A marker here is a hard error. Mirror `upstream` = HEAD and **may** push for kit contribute. |
| Product  | **required**       | product mode. `upstream` = immediate parent, push URL `no_push`.                                                   |

A product has one parent and does not add a remote to its grandparent. Kit HEAD ships `config/kit/deny-upstream-remotes.json` with `Roxabi/roxabi-boilerplate-cf`. The hook normalizes remote URLs to `owner/repo` and matches that identity exactly (HTTPS, `ssh://`, or scp-style `[user@]host:owner/repo`, with or without `.git`). Products inherit the file and do not name the grandparent. A mirror must not edit it: the edit would conflict on every HEAD sync. The product's immediate parent is already blocked by the remote name `upstream`. Mirror synchronization is an operator concern, not a product gate ([ADR-0009](../architecture/adr/0009-kit-namespace-polarity-inheritance-marker.md) D4/D8).

## Day-0 checklist

**Product bootstrap uses an independent repository, not the GitHub Fork button.** This is a Product topology rule, not a restriction on copying or forking the public MIT-licensed Kit; contribution permissions are in [CONTRIBUTING](../../../CONTRIBUTING.md). Polarity gates are separate: `deny-upstream` is a no-op only when `config/product/inheritance.json` is absent; `zero-edit` is product-mode whenever that marker exists and origin is **not** in `kit_origin_allowlist`. A fork named `org/<product>` plus the marker works, but remains coupled to the GitHub fork network. A fork that keeps a Kit slug without a marker fails closed (`cannot classify`). Start a Product from an empty repository so its visibility, deletion and PR destination remain independent of the Kit.

1. Create an **empty** private product repo `org/<product>` with merge commits only, so upgrades keep Kit ancestry: `gh repo edit <org>/<product> --enable-squash-merge=false --enable-rebase-merge=false`.
2. Clone the **immediate parent** into a fresh, dedicated directory, then run the [day-0 generator](./create-product-day0.md). Do not use a linked worktree or the Kit checkout.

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
5. **CI App for merge-on-green:** configure the recommended target-only GitHub App, or an explicitly approved [shared-App owner exception](../ci-app-setup.md#shared-app-owner-exception), with repository-level `CI_APP_PRIVATE_KEY`, `CI_APP_ID` and all four numeric-identity `HEAD_AUTH_*` variables per [CI App setup](../ci-app-setup.md#trust-and-setup). On GitHub Free private, org-level Actions values do not reach private repos. If the App is verified inactive, use separately authorized manual merges; a missing key or unreadable configuration is not inactive mode.
   An App-only `main` ruleset blocks that manual path; follow its [bounded disable and restore procedure](../ci-app-setup.md#manual-landing-with-an-app-only-ruleset).
   Create the eight triage labels (`size:*`, `P0-critical`…`P3-low`) on the product repo with the block in [`docs/agents/issue-tracker.md`](../../agents/issue-tracker.md) § Labels, with `REPO=<org>/<product>`: every command passes `--repo`, so neither a remote named `upstream` nor a `GH_REPO` override sends the labels to the parent repo. That block only creates or updates those eight labels; it changes no issue. `issue-triage` refuses a label the repo does not carry, and `dev-review` reads the review tier only from `size:`. The contract file itself is inherited unchanged (kit surface: `tool_mandated_paths` + `protected_files`); product additions go to `docs/product/issue-tracker.md`.
   Optional shortcut with the `issue-triage` plugin: `issue-triage init` keeps that contract (`contract: keep-existing`, byte-identical, so `zero-edit` stays green) and creates the missing labels, without recolouring existing ones. It follows the `gh` default, so first require `gh repo set-default --view` to print `<org>/<product>` (step 2 sets it): `gh` ranks a remote named `upstream` ahead of `origin`, and otherwise init writes to the parent repo while printing `writes: 0`. Run `--dry-run` first and require two things: `repo: <org>/<product>`, and `relabel issues: 0` — a non-zero count means init will rewrite existing issue labels (`size:m` → `size:M`, `priority:*` → `P*-*`, and it removes `ready-for-agent`), so stop if that family belongs to the product. `/feature init` leaves the contract untouched too. Repo resolution is tracked upstream: [roxabi-plugins#614](https://github.com/Roxabi/roxabi-plugins/issues/614).
6. Choose the Product's terms in the root `LICENSE` ([Zones](../product-consumer-contract.md#zones)), then add product apps only under `apps/<product>-*`.
   The generator stages Product App manifests and configures Dependabot. For later Apps, stage
   each `package.json`, then regenerate and check:

   ```bash
   bun --no-env-file --config=config/kit/bunfig.gates.toml scripts/kit/configure-product-dependabot.ts
   bun run zero-edit
   ```

   Commit `.github/dependabot.yml`. The [bounded scan](../product-consumer-contract.md#product-dependabot-configuration)
   skips version updates for Kit names. Update those and inherited workflow pins through the Kit.
   App-only scanning does not isolate Bun mutations. Review all of `bun.lock`; use the manual route
   if the robot cannot produce a conforming Product-only diff. Keep Dependabot alerts enabled.
7. The generator syncs `core,audit` to the Product API. Later, [sync Kit schema](../kit-schema-sync.md#happy-path-greenfield) to keep the recorded selection. For named sets see [Core vs opt-in](#core-vs-opt-in). Last-resort clones: `--adopt` immediately (refuses drifted bytes and applied files matching unselected sets). Do not copy `apps/example-api/migrations`. Product domain SQL starts at `1000_`.
8. Auth: `createBetterAuth` from `@kit/auth/factory` (per-request factory, magic-link + reset EmailPort, optional `onFirstSession`). Mount it per the [Better Auth mount contract](../product-consumer-contract.md#better-auth-mount); step 7 already synced its schema sets. Env helpers (`getBetterAuthSecret`, `assertBetterAuthConfigured`, `allowPublicSignup`) from `@kit/auth`. Tables: `@kit/auth/schema`. SPA forgot/reset/change-password forms from `@kit/auth/react` (app owns routes, chrome, catalogs). See `example-api/src/lib/better-auth.ts` only as a **thin Env adapter**, not the factory. Never import `@kit/auth/react` from a Worker.
9. Keep Root and Product gates green. The generator wires Product validation from the [templates](../templates/).
10. Cloudflare: fill `config/kit/deploy.cf.local.toml` (gitignored) from `config/kit/deploy.cf.example.toml` with the account ID, zone and hosts. Follow the [environment and cutover protocol](../environments.md): connect Builds/Pages to `deploy/main` or `deploy/staging`, not `main`/`staging`, and commit `config/product/deploy-gate.json` with your Product workflows.
    Set production `placement.region` near the D1 primary; confirm `served_by_colo` from a D1 read span using the [placement runbook](../deploy-cloudflare.md#production-worker-placement).

## Web starters

`--web` copies `apps/starter-web`, one signed-in page. `--web-shell` copies `apps/starter-web-shell`, a responsive `@kit/ui` shell with sign-in, Organization switcher, App-defined navigation, theme and language choices, and state pages.
Both take their [visual identity](./create-product-day0.md#visual-identity) from `config/product/identity/`; the shell's storage keys and local CSS live in its `src/identity/`. Shell limits: no sign-up, password recovery, invitations, Organization creation, delegated sessions or Platform Role screens; locale stays in the browser. See its [README](../../../apps/starter-web-shell/README.md).
Locales: `createReactI18n` from `@kit/i18n/react`; its catalog keys set them and one hides `LocaleSwitcher`.

## Project foundations and first issue

1. Decide the authentication surfaces (session cookie or `sk_`), and choose organization modules and roles if the product is multi-tenant ([ADR-0003](../architecture/adr/0003-multi-tenant-rbac-modules.md)).
2. Compose `@kit/ui` in `apps/<product>-web`; see the [theme recipe](../ui-kit.md#product-theme-recipe). Inventory Product App environment variables for API and UI.
3. Capture the product brief in `docs/product/*`, then open the tracker and GitHub issues.
   The product agent entry point is `docs/product/AGENTS.md`; the kit `AGENTS.md` routes agents to it when present.
4. Implement under `apps/<product>-*` and Product workflows. For APIs, [sync Kit schema](../kit-schema-sync.md#happy-path-greenfield) to keep recorded sets; Kit `validate:full` does not check the Product manifest. If Better Auth is mounted without `audit`, run once with `--modules` naming `core`, `audit` and every recorded set (see [mount contract](../product-consumer-contract.md#better-auth-mount)).
5. After the last change, run Product validation manually if Product apps exist; keep it green. Push with the installed hook to run the Root gates; open the PR against Product `main`, not a `staging` landing branch.

Land shared kit fixes on a kit clone; products receive them by fetching and merging their immediate `upstream`.

## Stack map

Inherit [`.dev/stack.yml`](../../../.dev/stack.yml), then fill the values below so they differ from the Kit's. The file is [Product-owned](https://github.com/Roxabi/roxabi-boilerplate-cf/issues/260), without a zero-edit exception: `check-stack-contract` compares values, not filesystem existence or bytes.

- `name`
- `backend.path` — `apps/<product>-api`
- `frontend` — `frontend.path` as `apps/<product>-web`, or replace the block with [`frontend: null`](https://github.com/Roxabi/roxabi-boilerplate-cf/issues/591) for an API-only Product
- `release.component`

On [upgrade](../product-consumer-contract.md#pulling-kit-upgrades), keep those values
(including `frontend: null`) and any `worktree.copy` additions; take Kit keys for everything else.

`landing.mode` is inherited (`merge-on-green`). The [Product rulesets](../ci-app-setup.md#product-upgrades) do not switch it to `native`. `check-stack-contract` rejects any `landing.required_checks` (`merge-on-green.yml` owns the list) and any `bun.*version` key.

`release.model` is inherited `trunk`. `/feature` bases on `main`. `/promote` with no ref named `staging` is `trunk_mode`: it does not apply; a release is an annotated tag, not a promote. A staging **environment** is optional and is not a PR base: fast-forward a pin named `staging` from `main`, and the Deploy gate (`SOURCE_BRANCH=staging`) moves `deploy/staging`. That pin must be a ref named `staging` — `promote-deploy.ts` sets `target = deploy/${source}`, so `deploy/staging` is not fed from `main` directly. omp-build `/promote` preflight treats any `refs/heads/staging` or `origin/staging` under trunk as `trunk_promote_pr` (opens a staging→main PR, never tags). It cannot tell that pin from a landing branch. Gap, not fixed here: [roxabi-plugins](https://github.com/Roxabi/roxabi-plugins) `plugins/omp-build/skills/promote/preflight.sh`. Do not create the pin unless you want that behaviour.

When keeping release notes, consider [opting in to Product release preparation](../product-consumer-contract.md#product-release-preparation-opt-in).

## Core vs opt-in

Day-0 default is `core,audit`: the Better Auth throttle needs `rate_limit_buckets`, which ships in `audit`, and without it every non-exempt Better Auth request returns 500. A Product not mounting Better Auth may explicitly select `--modules core`. Adding any other set is an explicit operator decision. A later run with `--modules` omitted retains recorded sets and appends their new catalog ids; it does not silently add `audit` to existing selections.

| Default Day-0                                                                                                     | Opt-in (named)                                                                                                                               |
| ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Auth (`@kit/auth` / `createBetterAuth`), default schema sync (`core,audit`), UI primitives, zero-edit marker, env | tasks (`@kit/tasks`), comments (`@kit/comments`), flows (`@kit/flows`), notifications (`@kit/notifications`), MCP product tools (`@kit/mcp`) |

Every command below names `audit`. Keep it when mounting Better Auth or composing Notifications administration writes; omit it only when neither requires the audit tables.

| Module            | Package                                                 | ADR / anchor                                                                   | Compose                                                                                                                                              | Lives in                                                                       |
| ----------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| tasks             | `@kit/tasks`                                            | [ADR-0007](../architecture/adr/0007-tasks-comments-kernel.md)                  | [Sync](../kit-schema-sync.md) with `--modules core,audit,tasks`                                                                                      | `apps/<product>-api`                                                           |
| comments          | `@kit/comments`                                         | [ADR-0007](../architecture/adr/0007-tasks-comments-kernel.md)                  | no catalog set `comments`; D1 is set `tasks` (id `tasks_comments`) — same `--modules core,audit,tasks` as above                                      | `apps/<product>-api`                                                           |
| flows             | `@kit/flows`                                            | [ADR-0005](../architecture/adr/0005-flows-platform-agentic-workflows.md)       | [Sync](../kit-schema-sync.md) with `--modules core,audit,flows`                                                                                      | `apps/<product>-api`                                                           |
| notifications     | `@kit/notifications/schema`, `@kit/notifications/repos` | [ADR-0019](../architecture/adr/0019-notifications-rules-inbox-and-delivery.md) | [Sync](../kit-schema-sync.md) with `--modules core,audit,notifications`; compose `notificationsDrizzleSchema`; administration writes require `audit` | `apps/<product>-api`; a schema set, not a governed Module                      |
| MCP product tools | `@kit/mcp`                                              | [`packages/mcp`](../../../packages/mcp/README.md)                              | no SQL set; import `createToolCatalogue` from `@kit/mcp`                                                                                             | the Worker that serves MCP                                                     |
| Remote MCP AS     | `@kit/mcp/hosted`                                       | [ADR-0015](../architecture/adr/0015-mcp-remote-oauth-worker.md)                | `createHostedMcpWorker`; declare the optional peers                                                                                                  | dedicated `apps/<product>-mcp` **or** the product Worker through `fallthrough` |

### Remote MCP OAuth (compose, do not fork)

Compose hosted Streamable HTTP and the Worker authorization server ([ADR-0015](../architecture/adr/0015-mcp-remote-oauth-worker.md)):

1. Use `createHostedMcpWorker` from `@kit/mcp/hosted`; do not fork `OAuthProvider`. If a dedicated MCP Worker shares the enrolled API workspace, [declare its non-issuer config](./migrate-request-authorization.md#non-issuer-release-targets).
2. Plug `McpIdentityPort` (Kit dogfood = Better Auth identity ticket). Its function form and `apiBaseUrl(env, request)` receive no `OAUTH_PROVIDER`; the port resolves identity, never mints. Register tools per authenticated `/mcp` request with `register(server, { identity })`.
3. Use optional `fallthrough` only for trusted product routes in the same Worker. It is not a sandbox or authorization point; it receives an env without `OAUTH_PROVIDER` and unchanged `ctx`. Omit it for `404`. The shell answers `fetch` only: export `{ ...productWorker, fetch: hosted.fetch }` to preserve `queue` and `scheduled`. Co-location puts consent on the product origin, where any script (XSS, user content, third-party script) can approve it for the signed-in user; an origin serving user content or third-party script uses the dedicated Worker instead.
4. Keep `/mcp` (including its prefix), `/authorize`, `/token`, `/register`, and `/.well-known/oauth-*` out of `fallthrough`; their encoded, trailing-slash, and doubled-slash forms are also reserved. Exclude all of them from Cloudflare Access.
5. Bind `OAUTH_KV`; deployed composes set `ENVIRONMENT=production` or `staging` and `MCP_PUBLIC_URL` to their public https origin (MCP at `<origin>/mcp`); CIMD needs `global_fetch_strictly_public` as its SSRF guard. Unset `ENVIRONMENT` plus a loopback-looking URL activates development DCR and `demo-loopback` policy; unset `MCP_PUBLIC_URL` serves OAuth only on a loopback development host.

Do not put Workspace client ids in kit secrets. FastMCP `GoogleProvider` is not the MCP resource AS.

`@kit/tasks` and `@kit/comments` are **incubating** and usable by products (ADR-0007 D6 / package.json). Their schemas and repositories are delivered, and Example App dogfoods them through `example-api` and `example-web`; migration files exist, but their application to any particular database is deployment-specific. Promotion remains separate: it requires a stable schema, a green example, and a first real product compose. ADR presence ≠ promotion.

Catalog sets without a package boundary are SQL only: `audit` is in the fresh default, while `rbac` and `demo` require explicit selection. `audit` is required for a Product that mounts Better Auth. Sync several at once with a comma list including `core` and every recorded set; `--modules all` takes every set that exists at that run and records them.

## Contract

- Zero-edit + remotes: [`docs/kit/product-consumer-contract.md`](../product-consumer-contract.md)
- Org map / which URL is kit parent: **operator SSoT** (outside this repo)
- CF account / zone for deploy: **local** `deploy.cf.local.toml` (not kit defaults)

## Never

- Bootstrap a Product through the GitHub **Fork** button (fork network, not polarity); this does not forbid public contribution forks
- Skip `config/product/inheritance.json` on day-0
- Pin a HEAD SHA when `upstream` is the mirror (or the reverse)
- Add a remote from a product to kit HEAD. The product talks only to its immediate parent.
- Edit kit-owned paths for product config
- `git push upstream` from a product clone
- Commit secrets
- Point wrangler `migrations_dir` at `packages/*/migrations` (not the apply path; journal is `apps/<api>/migrations`)
