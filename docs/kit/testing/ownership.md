# Testing

## Ownership (axial — PRIMARY = packages)

| Layer                                         | Owns tests for                                                                                          | Does **not** own                                                                           |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| **`packages/*`**                              | Public API of the capability (crypto, AppError, `joinObjectKey`, UI primitive contracts, MCP allowlist) | Product scenarios (e.g. the reference frame's artefact, slug 409, `private_key` read mode) |
| **`apps/example-*`**                          | Composition: Hono + D1/R2, dual auth wire, demo IDOR, CORS, cookies, design-system smoke                | Re-implement package crypto N times                                                        |
| **`apps/<product>-*`** (product repositories) | Product risks of its own domain (e.g. upload modes, archive extraction, serving product content)        | Forks of `@kit/*` stacks                                                                   |
| **`scripts/kit/*` / `tools/*`**               | Architecture gates (kit-bar script names live in root `package.json`, not here)                         | Domain behaviour                                                                           |

The sections below name each owning suite and what its evidence does not establish. Open the
suite for the cases it asserts.

### Session-bound Impersonation

Package: `packages/auth/src/repos/impersonation.test.ts`. App composition with real Better Auth
cookies, SQL migrations and SQLite: `apps/example-api/src/test/impersonation/`. Web:
`apps/example-web/src/lib/impersonation.test.ts`, `lib/api.test.ts` and
`components/auth-gates.test.tsx`. Local browser proof uses the actual example UI and API with
Better Auth and disposable SQLite through the Node adapter.

Audit records attempts, not dispatch success. Permission-card tests cover client conflict
handling, not server-side atomic concurrency control. This is not proof of a deployed Cloudflare
runtime, external audit retention, product-specific route admission or successful completion of
every audited attempt. Product routes must be admitted explicitly; an unlisted route remains
refused.

### Notifications pure core

`packages/notifications/src/*.test.ts` exercises the public root; `rule-snapshot.test.ts`
protects the resolver observation boundary and asserts decisions and eligibility, not incidental
property-read counts. `apps/example-api/src/lib/notifications-dogfood.test.ts` owns the App's
Notification type declarations; these do not wire producers or exercise a provider.

The root remains pure. Persistence proofs below do not establish live membership hydration,
producer wiring, Workflow execution/retries or email/Slack delivery.

### Notifications persistence

The Package repository suites (`packages/notifications/src/repos/*.test.ts`) cross the public
`/schema` and `/repos` interfaces against all real, sorted Example App migrations with foreign
keys enabled. `admission-reconciliation.test.ts` exercises the ADR-0020 observation contract.
`cursor-keys.test.ts` makes the public parsers reject unknown `__proto__` keys; no
endpoint-specific key suppression or prototype-pollution claim is introduced.

The ordinary Package suites use the SQLite-backed D1 adapter and alone do not prove concurrent
native D1 execution or Cloudflare production behavior. The pure core and persistence share the
unchanged Package coverage floors. The App supplies the Workflow digest and never-reused Delivery
IDs; repository validation checks identity coverage, shape and fixed deadline, not the digest
computation. Purged history is not a permanent deduplication journal.

### Notifications HTTP composition

`apps/example-api/src/test/notifications/*.test.ts` crosses the shipped Hono HTTP interface with
real Better Auth sessions, real org-bound keys and all applied migrations. It extends
CP-IDOR/CP-UNAUTH per Notification resource. Cursor boundary cases use keys the fixed App
registry actually produces, not hypothetical maximum lengths. API catalogue tests run in
`i18n:check` alongside the Web catalogues.

Local HTTP and browser tests do not establish production behavior, source-object authorization,
Workflow resumption, provider sending or durable Delivery execution.

### Notifications App service and producers

App service suites (`apps/example-api/src/test/notifications/service*.test.ts`) run `notify` /
`resolve` with real persistence adapters and all applied migrations. Task regressions
(`task-*.test.ts` there) cross the HTTP mutation surface and the consumed mutation-event hook;
Flow producer and route regressions live in `apps/example-api/src/flow-notifications*.test.ts`.

Resolution is bounded best-effort: a failed compensation or exhausted callback can leave a stale
notice, and a cancelled owner need not run its closing callback. Successful business writes
remain committed. Producer-time object ACL/action eligibility is not continuous source-content
revocation; retained parameters remain subject to ADR-0019's minimal-disclosure contract and
source links still require current route authority.

Local tests do not prove Cloudflare production behavior, provider sending or durable Delivery
execution. An intention past its fixed admission horizon is not eligible for a newly created
owner merely because it remains pending; automatic eventual sending is not promised.

### Notifications email Delivery owner

The App's `apps/example-api/src/notifications-delivery/*.test.ts` suites own Delivery identity,
deadlines, admission, native-result projection, retries and email classification. Their
explicit memory Workflow adapter models identity/presence; it does not execute a native
Workflow. Production retry helpers use explicit constant backoff, so the runtime's default
multiplier cannot change a dynamic delay. The server Organization inventory is not globally
bounded; only each Organization's reconciliation page and purge batch are bounded.

Local tests do not prove Cloudflare production behavior, effective account retention, recipient
receipt or exactly-once delivery. Verify default native success/error retention before
deployment. `EmailPort` has no provider-hint field, so helper tests do not establish end-to-end
provider-hint behavior.

### Shared test support

Share technical mechanics, not a global scenario or mock framework. Keep fixtures inside the Package or App that owns their data.

| Seam                | Shared support                                                                                                                                                                        | Remains local                                                                           |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| SQLite-backed D1    | `@kit/db/testing` (`createSqliteD1`), separate from the production entry point                                                                                                        | DDL or real migrations, foreign-key mode, records and database lifetime in each wrapper |
| API composition     | `apps/example-api/src/test/api-fixture.ts`: app/env/db composition, demo seed options, sign-in and request headers                                                                    | Scenario data, historical migrations, R2 and Workflow doubles                           |
| Web pages and hooks | `apps/example-web/src/test/`: provider harness, lightweight `query-client.ts` registry, fresh QueryClient and memory history, Me/Organization factories, strict `apiFetch` dispatcher | Plans, runs, Role–module grants and concurrency scenarios                               |

Synthetic API fixtures may inject `hashFixtureCredential`, which reuses one hash per exact
synthetic password within a loaded test file. Same-password fixture accounts therefore share
salt and hash; this is not proof of independent salts for fixture accounts. Default seed calls,
credential creation, password changes, sign-in and verification keep real crypto.

For client error contracts, cover both `ApiError` envelopes and non-envelope
`HttpError` responses, including status-based consumer behavior and 401 callbacks
whose synchronous or asynchronous failures must not replace the HTTP rejection.
Keep network failures distinct from HTTP responses; never rely on raw error bodies
as user-facing messages.

- **API:** request `Cookie` uses cookie pairs; raw `Set-Cookie` remains response data for flag assertions. Pass the Organization explicitly when required. In Flows fixtures, `provisionOperatorWriteOnAcmeOverHttp` requires HTTP `201`; `seedOperatorWriteOnAcme` establishes a DB precondition. Choose the layer deliberately — no HTTP-to-repository fallback.
- **Web:** declare method/path handlers at the `apiFetch` seam; unexpected requests fail teardown even if a query catches the rejection. Client HTTP-contract tests keep the real client seam. Render errors fail too: an intentional negative case declares a narrow, test-scoped `allowRuntimeError` that must actually match an observed error; a caller's `onCaughtError` cannot suppress the guard. Route tests await destination content, not just an updated URL or an absent fallback. `apps/example-web/src/test/support-guards.test.tsx` exercises the guard contracts.
- **Lifetime:** the D1 adapter owns no Vitest hooks. A wrapper registers `onTestFinished` immediately after each native SQLite allocation, before pragma, DDL or migrations can throw. The shared Web outer `aroundEach` owns capture and cleanup, so a failing consumer teardown neither skips support cleanup nor erases the original failure; `apps/example-web/src/test/shared-finalization.test.ts` proves this in an isolated child process. Cleanup failures do not retroactively invoke `onTestFailed`. Console-mock compatibility covers spies created on the captured console method; it is not a general mock-owner resolver.

`packages/db/src/sqlite-d1.test.ts` runs the same binding scenarios against the adapter and **actual local D1** through pinned Miniflare/workerd. It belongs to ordinary Package `test` and `test:coverage`, not an opt-in command, and needs no Cloudflare credentials. It is a bounded binding-contract proof, not a substitute for migration, deployment-configuration or remote-D1 verification.

### Browser E2E

Run from the repository root:

- **Overlay smoke (API + web started by you):** `bun run test:e2e:design-system`. It polls the API `/health`, then the web root, for a 2xx status. Each server has a 30-second polling window; a request already in flight may finish after it. That run also builds the surface gallery and opens the generated page to recover an invalid fragment. The command and its `apps/example-web/scripts/e2e-*.ts` journeys are `kit_only` and absent from a Product.

  Your services must already reach each other. `E2E_API_PORT` and `E2E_WEB_PORT` alone suit services already routed to those ports; they do not reconfigure a running Vite proxy, which picks its API target at startup. To move the API, export the same `E2E_API_URL=http://127.0.0.1:18937` before starting Vite and for this command, set `E2E_WEB_PORT=19153` for the command, and put `http://127.0.0.1:19153` in the API's `CORS_ORIGINS`.
- **Full Kit suite:** the Kit runs its browser suite with Chromium, Vite preview and a freshly migrated and seeded local D1. Failed browser journeys retain traces and screenshots. The runner is a `kit_only` file and is absent from a Product.
- **Quickstart smoke:** the Kit runs the README quickstart with ports 8787 and 5173 free. It migrates and seeds the checkout's local D1. The runner is a `kit_only` file and is absent from a Product.
- **Kit only:** Kit browser E2E runs Chromium and quickstart on `main` pushes and manual dispatch, outside `validate:full`. The workflow is a `kit_only` file and is absent from a Product. See [the observation criteria](phased-tooling.md#phased-tooling). Product journeys stay the opt-in [product workflow](../templates/product-e2e.example.yml).

### When product lands

- Product tests live only under `apps/<product>-*`.
- Kit banlist + extract remain green; product debt must not lower kit T0 floors.
- A product's own risks (for the reference frame: zip-slip, `private_key` → 404) become **mandatory product tests** when its code lands — not pre-baked as product fixtures inside packages.

---
