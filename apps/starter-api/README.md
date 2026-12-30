# @kit/starter-api

Minimal Hono Worker: Better Auth password sessions, Organization-scoped members and first-login audit. Only the `core,audit` schema sets are installed. No example App dependency or optional capability is mounted. `src/platform` wires shared policy; `src/modules/members` owns the neutral member listing.

## Local development

Copy `.dev.vars.example` to `.dev.vars` and set a local secret. Public signup is enabled only by that local file; it is off by default. Run `bun run --filter @kit/starter-api db:migrate`, then `bun run --filter @kit/starter-api dev` (port 8787). Run `bun run --filter @kit/starter-api test` for SQLite-backed HTTP tests. Remote deployment requires a real D1 database, strong secret, production URL and explicit trusted CORS origins. This starter has no email transport, so password recovery is not configured.

For a same-origin SPA and API on one Worker, see the [one Worker playbook](../../docs/kit/playbooks/one-worker-site.md). Vite proxy development remains available; static assets are optional when running the API alone.

`GET /api/me` returns the current profile and memberships; `GET /api/orgs/:orgId/members` requires a session or organization-bound key and current membership. Better Auth's Organization routes are disabled: provision Organizations and memberships through your Product's authorized administration flow.

API keys require the independent `read` scope for both endpoints. The `keyScope` hook in `src/platform/auth.ts` allows only the listed route registrations; the Better Auth mount refuses API keys. Public routes do not load or use credentials. The scopes migration preserves legacy keys with `read,write,admin`; newly created keys must receive explicit scopes.

## Where to add

In a Product, these paths apply to your generated copy of this starter. Product domain stays out of the Kit starter ([ADR-0022](../../docs/kit/architecture/adr/0022-minimal-starter-apps.md)).

| To add                      | Edit                                                                                                                           |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| HTTP route                  | A route file in `src/modules/<name>/routes.ts`, mounted from `src/app.ts`. The member list is `src/modules/members/routes.ts`. |
| Service                     | `src/modules/<name>/service.ts` (member listing: `src/modules/members/service.ts`).                                            |
| Persistence                 | `src/modules/<name>/repository.ts` (member listing: `src/modules/members/repository.ts`).                                      |
| Middleware or API key scope | `src/platform/auth.ts` (`platformMiddleware`, `keyScope`, `requireOrg`).                                                       |
| Domain migration            | A new file in `migrations/` at `1000_` or above. Do not edit applied Kit migrations.                                           |
| Module test                 | A colocated `*.test.ts` (member listing: `src/modules/members/members.test.ts`).                                               |
| D1 HTTP test                | `src/test/d1-route-fixture.ts` (`createStarterHttpFixture`). Round-trip budgets are in `src/test/d1-budgets/`.                 |

## Private liveness

The named `Health` entrypoint serves only `GET /health`. It proves that the receiving Worker
can answer, not that its dependencies, public routing or login work. It does not enter the
application router, expose diagnostics or replace [Deploy verify](../../docs/kit/deploy-verify.md).
No caller is bound by default. Leave Cloudflare Access and public routes unchanged.

The starter uses the unscoped package name (`starter-api` here, `<product>-api` after
generation). The Example API uses `example-api`. To adopt in an existing API, add `@kit/health`
as a workspace dependency and add this class alongside the default export in `src/index.ts`.
Replace `starter-api` with the stable identity that the caller expects:

```ts
import { WorkerEntrypoint } from 'cloudflare:workers'
import { privateHealthResponse } from '@kit/health'

export class Health extends WorkerEntrypoint<{ ENVIRONMENT?: string }> {
  fetch(request: Request) {
    return privateHealthResponse(request, 'starter-api', this.env.ENVIRONMENT)
  }
}
```

Set `ENVIRONMENT` on the **receiver** (`development`, `test`, `staging` or `production`).
Deploy that Worker first. On the **caller**, bind only the target for each monitored
environment. For example, in the caller's staging configuration:

```toml
[[env.staging.services]]
binding = "API_HEALTH"
service = "starter-api-staging"
entrypoint = "Health"
```

**Do not omit `entrypoint`**: that would target the entire default Worker. Use a distinct
binding per destination if one caller monitors multiple environments. Replace the old
whole-Worker binding for this probe rather than retaining it as a fallback.
See [Cloudflare named entrypoints](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/rpc/#named-entrypoints).

Call `env.API_HEALTH.fetch('https://health.internal/health', { redirect: 'manual' })`.
The host is ignored. Require 200, `Cache-Control: no-store`, `ok: true` and the expected
`service` and `environment`. Invalid identity returns 503 with only `{ ok: false }`.
Other paths or methods, queries (even an empty `?`), fragments, bodies and upgrades
return 404. Treat errors as failures; do not retry through a public hostname.

Run `bun run test src/health-binding.test.ts` from the API directory. The test starts
two local Workers, checks the receiving environment and service, rejects `/api/me` through
the same binding, and checks the public version response separately. After publishing,
confirm the result from the actual caller; a public HTTP 200 does not verify its binding.

## Optional maintenance mode

The starter does not install a maintenance route. The separate [Worker](src/maintenance/worker.ts) can serve a 503 page even while the application is unavailable. Neither a redeploy of the application nor the end of an estimate reopens traffic.

1. In a Product, copy [the template](maintenance.example.toml) to `apps/<product>-maintenance/wrangler.toml`. Point `main` at `../<product>-api/src/maintenance/worker.ts`. Give each environment its own Worker name and exact proxied hosts. Keep this Worker out of application deploys. It needs no database, application secrets or assets.
2. Use [Workers Routes in front of Custom Domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/#interaction-with-routes) or a proxied origin. Do not stack two Worker Routes: `fetch` on the outer Route needs to reach the original application. Check for more specific routes, DNS aliases and cache rules. Cover every web, API and hosted MCP entrance. Set `WEB_HOST` and `HEALTH_HOST` to bare hostnames; they may be identical.
3. On the **application**, repeat `[env.<name>.version_metadata]` with `binding = "CF_VERSION_METADATA"` for each named environment and [tag application deploys](../../docs/kit/deploy-verify.md#contract). Only the exact `GET`/`HEAD /health` on `HEALTH_HOST`, with no query delimiter or upgrade, can trigger the probe. [Cloudflare can normalize the request URL before the Route](https://developers.cloudflare.com/rules/normalization/). The Route does not forward the client URL or headers: it sends a new anonymous HTTPS probe to the configured host and `/health` path. Its response is the application's real status and uncached `versionTag` (`null` without a tag). Do not cache this URL.
4. In the **maintenance** config, set the selected environment's `PUBLIC_REASON` (French) and optional `PUBLIC_REASON_EN` (English) to public plain text. Explain what users cannot do and why, without internal details. The document uses browser language preferences (French by default) and supplies a localized default when the selected translation is missing. `PUBLIC_NAME` overrides the resolved display name when set. Optionally set `ESTIMATED_RETURN` to an ISO date and time with `Z` or a numeric offset. The page shows local time and a countdown, then extended maintenance. Omit the estimate when unknown. Retry always navigates to `/` with GET.
5. Check the selected config from `apps/<product>-maintenance` with `bunx wrangler deploy --env staging --dry-run`. Use the Product's authorized publishing process for this Worker only, always naming the environment. First publish with `MAINTENANCE_MODE = "off"` and verify normal traffic. Set `"on"` and republish to close. Only `"off"` or an absent mode passes traffic through; a typo stays closed.
6. Confirm propagation on every host before starting work: HTML navigation, a static file, API and MCP must return uncached 503, and `/health` must still report the serving version. Check the other environment is unchanged. After the application deploy, verify the expected tag and continued closure. Explicitly republish the same maintenance Worker with `"off"` and verify normal responses.

To brand a Product copy, set its resolved Visual Identity in `src/maintenance/identity.ts`; the
Worker entrypoint passes it to `createMaintenanceWorker`. The header uses the display name's initial as a readable mark in both modes.
Optionally map a local icon or logo path to trusted, self-contained SVG from the Worker source
(icon first, then logo). The card shows the artwork as a standalone image, keeping its own colors
and styles. Include its own backdrop if it needs one. If it is not bundled, the card shows the
neutral maintenance symbol instead. Do not fetch artwork or fonts from the App. The document
follows the available browser color preference without setting cookies or reading a session.
`src/gallery.preview.ts` renders the same page for the [surface gallery](../../scripts/kit/gallery/README.md)
without and with an estimate, without setting `MAINTENANCE_MODE`.

This only stops new HTTP requests reaching the Route. Drain in-flight requests and open streams separately. Suspend relevant Cron Triggers, Queues and Workflows, and account for service bindings, direct origins, `workers.dev`, previews, other hostnames and already cached clients. For authentication cutovers use the [fleet barrier and drain procedure](../../packages/auth/README.md#pause-and-drain-the-fleet), not this page.

## Copy / rename map

| Starter value                            | Product replacement                             |
| ---------------------------------------- | ----------------------------------------------- |
| `apps/starter-api`                       | `apps/<product>-api` (including manifest `app`) |
| `@kit/starter-api`                       | Package name; unscoped part identifies `Health` |
| `starter-api`                            | Worker name in `wrangler.toml`                  |
| `starter-api-local`, `local-starter-api` | Product D1 name and database ID                 |
| `@kit/starter-api` README title          | Product API title                               |

After copying to a Product path, keep the existing journal and run the [schema sync command](../../docs/kit/kit-schema-sync.md#happy-path-greenfield) with `--modules core,audit` to append future Kit changes. The sync tool refuses Kit-owned starter paths. Domain migrations begin at `1000_`; never edit applied Kit migrations.
