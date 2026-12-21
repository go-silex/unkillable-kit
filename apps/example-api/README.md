# @kit/example-api

This Worker API demonstrates kit composition; it is not a product template.
See [start a product](../../docs/kit/playbooks/start-product.md#architecture-default--compose-do-not-clone).

## Source map

- `src/routes/` and `src/middleware/`: HTTP routes and guards.
- `src/services/`, `src/repos/`, `src/db/`: services and persistence.
- `src/flows-run/`, `src/jobs/`, `src/notifications-delivery/`: execution and delivery.
- `src/lib/`, `src/messages/`, `src/seed/`, `src/test/`: helpers, messages, fixtures and tests.
- `src/index.ts` and `src/app.ts`: entry and application composition.

## Composition

- Kit dependencies: `@kit/api-client`, `@kit/auth`, `@kit/comments`, `@kit/core`, `@kit/db`, `@kit/email`,
  `@kit/flows`, `@kit/i18n`, `@kit/infer`, `@kit/notifications`, `@kit/observability`, `@kit/storage`, `@kit/tasks`, `@kit/types`.
  Live `infer` uses `@kit/infer` (`gatewayInferPort`); profile names are the granted model ids. Driver tests keep `inferMock`.
- With `OBSERVABILITY_OTLP_LOGS_ENDPOINT` and `OBSERVABILITY_OTLP_KEY` set, `onError` and the
  Better Auth mount export handled `5xx` failures, and `POST /api/observability/exceptions` relays browser reports when
  `OBSERVABILITY_BROWSER_INTAKE=true` ([exception capture](../../docs/kit/observability.md#exception-capture)).
- With `OBSERVABILITY_OTLP_TRACES_ENDPOINT` also set, `requestTracing` records a server span per
  request (`c.get('trace')` for `db` and `fetch` child spans), links exported exceptions to it, and
  `POST /api/observability/spans` relays browser request spans when the browser relay is on
  ([request tracing](../../docs/kit/request-tracing.md)).
- Example consumer: `apps/example-web`.
- `Health`, the named [private liveness entrypoint](../starter-api/README.md#private-liveness),
  uses `@kit/health` to report `example-api` and `ENVIRONMENT` without calling Hono.
  It does not expose the public route's version, signup flags or local demo data.
- Organization representation uses stable App ID `example-api`. Applying migrations does not
  enable it. The local demo seed creates an enabled row when none exists; reseeding preserves
  any explicit disablement. Confirm and start use a personal session; explicit return shares
  `/api/impersonation/stop`. Example reads do not renew inactivity.

### Security-audit retention

The Example Deployment keeps security-audit events and subject representation journal
entries for the lifetime of its Deployment database. There is no separate journal expiry
or scheduled deletion for either record set. Use synthetic data for the local demo and
discard its database when the demo ends. Returning, signing out, leaving an Organization
or disabling representation does not delete retained history. Products must document
and implement their own Deployment's security-audit retention before opting in.

## Local development

- Configure `.dev.vars` first: see the [quickstart](../../README.md#quickstart).
- Prepare local data: `bun run --filter @kit/example-api db:migrate`, then `bun run --filter @kit/example-api db:seed`.
- Start locally without a Cloudflare account: `bun run --filter @kit/example-api dev`.
  Workers AI is unavailable locally; inference calls fail with `CONFIG_INVALID` when not configured.
- To use remote Workers AI, configure an AI Gateway and log in to Cloudflare, then run
  `bun run --filter @kit/example-api dev:ai` instead.
- To try representation, sign in as the seeded Staff Agent, open Members in Acme Client and
  represent Team Owner. After returning, sign in as Team Owner to read the personal journal
  in Settings. No hosted Deployment is opted in by the local seed.
- Test: `bun run --filter @kit/example-api test`
- Typecheck: `bun run --filter @kit/example-api typecheck`

## Where to add

| To add                      | Edit                                                                                                                                                                                                                                                                                                                                                                                                          |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| HTTP route                  | A route file in `src/routes/`, registered with `app.route` in `src/app.ts`.                                                                                                                                                                                                                                                                                                                                   |
| Service or domain logic     | `src/services/`. Persistence stays in `src/repos/`; the schema is `src/db/schema.ts`.                                                                                                                                                                                                                                                                                                                         |
| Middleware or API key scope | `src/middleware/`. A key reaches a handler only if `keyScopeRoutes` in `src/middleware/authorization.ts` lists that method and path.                                                                                                                                                                                                                                                                          |
| OpenAPI operation           | Declare the route with `@hono/zod-openapi` (shared responses in `src/lib/openapi.ts`). From the repository root, `bun run openapi` rewrites the snapshot and `bun run openapi:check` gates it ([API contract](../../docs/kit/api-contract.md)).                                                                                                                                                               |
| Cursor-paginated list       | Follow `src/routes/admin-audit.ts` (bounded `limit`, `cursor`) → `listRecentAuditEvents` in `src/services/audit.ts` (clamp, keyset from `src/services/list-cursor.ts`, `takeListPage` from `@kit/core`) → `src/audit.test.ts` (two pages, legacy cursor refused). Each endpoint validates its own keyset. The wire envelope is [ADR-0010](../../docs/kit/architecture/adr/0010-list-page-cursor-envelope.md). |
| Unit test                   | A colocated `*.test.ts` next to the source. Shared fixtures live in `src/test/`.                                                                                                                                                                                                                                                                                                                              |
| D1 or HTTP integration test | `src/test/d1-route-fixture.test-support.ts` (`createRouteFixture`).                                                                                                                                                                                                                                                                                                                                           |
