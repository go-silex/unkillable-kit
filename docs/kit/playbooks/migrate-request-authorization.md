# Migrate to request authorization

Upgrade from `unkillable-kit/v0.7.x` to `v0.9.0` using the Kit authorization core in
[ADR-0026](../architecture/adr/0026-request-authorization-kit-core.md). If the Product already adopted
`v0.8.0` or `v0.8.1`, also apply [Replace the v0.8.x surface](#replace-the-v08x-surface). Keep the same
issuer and cookie configuration: existing sessions and cookies stay valid, and the cutover needs no
forced sign-in. Check schema readiness separately (see [Module facts](#enable-module-facts)).

## Replace the removed exports

Upgrade the App's `better-auth` dependency: the `@kit/auth` peer range is `^1.7.28`. See the
[auth entry points](../../../packages/auth/README.md#entry-points).

From `@kit/auth`:

- `BetterAuthLike`, `CreateBetterAuthSessionPortOpts`, `createBetterAuthSessionPort`,
  `ResolveSessionInput`, `SessionPort`, `SessionPayload`: pass the shipping issuer directly.
  On Hono use `authorization.session(c)`; for a standalone read use
  `resolveRequestSession({ db, headers, auth })` from `@kit/auth/snapshot`. It returns `null` or
  a session identity with `subject` (not `sub`), `sessionId` and `email`, not `exp`. It throws a
  `503` error when the database cannot be read, and an internal error when `auth` is not an issuer
  from the Kit factory. It does not write cookies or refresh the session.
- `createRequireAuth`, `DualAuthPorts`, `RequireAuthContext`, `resolveDualAuth`: use
  `createRequestAuthorization<AppEnv>` from `@kit/auth/hono` and mount its guards. Replace
  injected ports with the issuer and the primary D1 binding.
- `ApiKeyRecord`, `AuthMethod`, `allowsApiKeyScope`: no public lookup row. Use the admitted
  identity from `authorization.view(c)` or the `ApiKeyAuthIdentity` type, and declare route
  scopes in the `keyScope` hook.
- `clearSessionCookieHeader`, `SessionCookieOpts`, `sessionCookieWireName`: no public wire-name or
  cookie-writing replacement. Keep cookie configuration with the issuer; for sign-out use
  Better Auth `POST /api/auth/sign-out`.

From `@kit/auth/hono`:

- `createKitRequireAuth`, `KitRequireAuthContext`: use `authorization.requireAuth` and your App's
  Hono environment type.
- `createKitOrgMiddleware`, `createOrgMiddleware`, `OrgContextPorts`, `OrgMiddlewareEnv`,
  `OrgMiddlewareVariables`: use the same instance's Organization, Platform Role and Module guards.

From `@kit/auth/repos/keys`:

- `findApiKeyByPrefix`, `findActiveOrgApiKeyByPrefix`: no public prefix lookup. Kit guards
  authenticate the key.

## Compose the authorization instance

1. Create one instance per App:

   ```ts
   export const authorization = createRequestAuthorization<AppEnv>({
     db: (c) => c.env.DB, // the primary binding, never a D1 Sessions handle
     auth: (c) => c.get('betterAuth'),
     modules: true, // only with the `rbac` schema set applied
     keyScope: (route, scopes) => {
       const entry = keyScopeRoutes.find((r) => r.method === route.method && r.path === route.path)
       return Boolean(entry && scopes.includes(entry.scope))
     },
   })
   authorization.middleware(app, () => app.use('*', requestId, cors, bindPlatform))
   ```

   See the [Example API wiring](../../../apps/example-api/src/middleware/authorization.ts) and the
   [Starter wiring](../../../apps/starter-api/src/platform/auth.ts).
2. Remove every global admission middleware: no key gate, no Impersonation gate, no call that
   authenticates or admits before routing. Authorization state loads on demand: a route guard,
   `session(c)`, or `betterAuthMount` with Impersonation configured or a Kit key or hosted dispatch present.
3. Mount the most specific guard on each protected route: `requireAuth`, `requireSession`,
   `requireOrgContext(opts)`, `requireOrgRole`, `requireOrgCapability`, `requirePlatformRole` or
   `requireModule(id, op)`. Guards authenticate using shared request state. Impersonation policy
   runs once per request when applicable; see below for key scope. `requireModule` also admits the
   Organization. Give every handler covered by the removed middleware an explicit guard or leave
   it public with no identity.
4. Mount `authorization.betterAuthMount` before the Better Auth handler on `/api/auth/*`. It lets
   anonymous requests and Better Auth's own Bearer tokens through, such as an OIDC access token at
   `/oauth2/userinfo`. It refuses a Kit API key (any `sk_` Bearer: `401` unless valid, then `403`)
   and a hosted dispatch, and applies the Impersonation fence, which still refuses any Bearer sent
   with an attached delegation.
5. `keyScope` must be synchronous and do no I/O. Only authenticated keys reach it: it must return
   `true` for every matched terminal registration, and at least one must match. No hook means
   refusal; a throw or non-boolean gives `503`. Kit checks the result, not I/O. The hook gets
   the registration's method and path: Hono answers `HEAD` with `GET`, so a key allowed to read
   the route may send `HEAD`. `requireSession` refuses a key with `403` (`This route requires a session cookie`);
   `session(c)` returns `null`. Neither calls the hook, nor does `betterAuthMount`, which refuses
   keys. Other route guards check key scope even after `session(c)`.
6. Register the App's global middleware on the served App, before any route guard, inside
   `authorization.middleware(app, () => { ... })`. Only the registrations made there count as
   middleware, and only before the first Kit guard. Hono reports `app.use` and `app.all` as `ALL`.
   Any matched `ALL` that is neither a Kit guard nor exempt middleware is terminal, even for the same
   function. It must pass `keyScope` for API keys or be declared for hosted dispatch. Never
   register an operation handler as middleware.
7. With Impersonation, pass `impersonation: { operation, fence, audit }`. `operation` classifies
   the request as `recovery`, `business` (Modules and `read`/`write`), `conflict` or `null`
   (unavailable during Impersonation), synchronously. `fence` reads the App's context header, and
   `audit` records each business attempt; an audit failure is a `503`. The view exposes the admitted
   delegation, so drop context variables the former gate set.

The Kit no longer plans the matched endpoint. Remove `authorization.allEndpoint`. Hono decides
overlaps and unknown addresses: an unknown address under a guarded prefix gets the guard's refusal
or the App's not-found handler, not a `503`.

## Read admitted facts and Product facts

- `authorization.view(c)` returns a frozen view of the stages admitted so far: `identity`,
  `delegation` (under Impersonation), `platformRole` and, after Organization admission,
  `organization` with its `id`, `kind`, `status`, `role`, `bypass` and `modules` map. A refused or
  pending stage is absent. The guards still set the `subject`, `sessionId`, `authMethod`,
  `keyOrganizationId`, `keyScopes`, `orgId`, `orgRole`, `orgBypass` and `platformRole` variables.
- Read Product facts with Product code in the handler, or in a step mounted after the guards it
  requires. Scope them to the admitted subject and Organization, and use at most one batch on the
  primary binding per operation. Reuse admitted facts instead of reading them again, and keep
  checks at the point of effect, including predicates inside write statements.
- A Product check only narrows Kit authority. A Module entry in the view describes access; it does
  not admit an operation by itself.
- `view(c)` is the snapshot admitted before the handler and does not observe the handler's writes.
  To return authority after an effect, such as a receipt or an authority ETag, read it with Product
  SQL after the commit.

### Preserve a visibility-based write precondition

For an ordinary member session, a stale-write `409` that must precede Module refusals mounts only
`requireOrgContext()` and then, in Product code:

1. returns `404` for a Module that is absent, or disabled by the Deployment or the Organization
   (`view(c).organization.modules`);
2. computes the precondition from what the caller can currently see and compares it with the
   submitted value (`409` on mismatch, `400` when missing or malformed);
3. enforces Module access from the view (`403`) before any effect, then writes with its own
   point-of-effect predicates.

Neither the comparison nor the refusal may reveal state the caller can no longer read.

## Enable Module facts

`modules: true` makes the Kit read every Module row of the selected Organization, with
availability and the Role–module grant, in the same batch. The bound database must have the `rbac`
schema set applied; a missing table is a `503`, not an empty map. Without the option, the view
reports Module facts as `disabled` and creating `requireModule` throws when the App is built. Remove
App-supplied Module descriptors. Verify existing Organization provisioning and repair only grants
meant to exist; no read or guard restores a missing grant.

## Handle admission responses

- **`503`:** a failed or unreadable authorization load, a duplicate required row, a hook that
  cannot decide or a failed attempt audit returns a generic response without dispatching the
  handler. Treat it as service unavailability; do not clear the session. A required row the Kit
  cannot decode, such as a Role–module grant whose `access` is not `write`, `read` or `disabled`,
  refuses every request that loads that Organization's Modules, whichever Module the route names.
  Repair the row: the Kit never admits on partial facts.
- **`401`:** an API key is refused if its owner is inactive, is no longer a member of the key's
  Organization, or that Organization is inactive, even on routes without an Organization.
- A route that reads only `session(c)` gets `null` for a key, so its own refusal applies: the
  Example MCP identity ticket route answers `401`, where the removed global key gate answered `403`.
- **`400` / `403` / `404`:** a repeated or malformed `X-Org-Id` gets `400` if the request reaches
  selector validation. Missing credentials on a protected route normally get `401` first, unless
  an earlier policy refuses the request. A valid, scope-admitted key targeting another Organization gets `403`, as does
  a path/header conflict or a change to the request's selection. Organization identifiers are compared exactly: the Kit no
  longer trims `X-Org-Id`, so a client must send the exact ID. For session callers without an allowed bypass, a nonmember
  gets `404` and a member of a suspended Organization gets `403`. Super-admin bypass still requires
  an active Organization, is audited and needs explicit opt-in for writes. An unavailable Module
  returns `404` even with bypass.
- A guard may receive an Organization chosen by the server through
  `requireOrgContext({ organizationId: (c) => id })`; a path or header naming another one is `403`.

## Enroll shipping Better Auth Apps in Root

1. In each shipping App's `package.json`, put `better-auth` in `dependencies` and set `kitBetterAuth`
   to the App-relative path of its sole shipping issuer module (for example `src/lib/better-auth.ts`).
   Use a named function declaration `export function createBetterAuth(env, baseURL)` whose final
   statement directly returns the single call to the named `createBetterAuth` import from
   `@kit/auth/factory` (alias the import). Do not substitute a test issuer.
2. In an enrolled App, every App-root Wrangler release target, including named environments, must
   use a relative, App-local runtime source `main` outside `dist` and `build`, without `build.command`
   or `no_bundle = true`. Every target remains bundled and inspectable. By default, each `main`'s
   App-local static dependency graph must reach a runtime call to `createBetterAuth` imported directly
   from the enrolled module; its local proof needs D1 bound as `DB`, the configured `migrations_dir`
   (defaults to `migrations`), and a working `POST /api/auth/sign-in/email` mount on that issuer.
   If a configuration does not issue sessions, add `"kitBetterAuthNonIssuers": ["wrangler.mcp.toml"]`
   beside `kitBetterAuth` in the Product App's `package.json`, replacing the example with its exact
   App-root Wrangler filename. This covers its default and all named environments; do not list issuer
   configurations. Omit the field when all configurations issue. See the
   [non-issuer release-target contract](#non-issuer-release-targets) for validation, fixture
   isolation and the limits of the local negative proof. An App that does not compose Better Auth
   can omit enrollment and use unbundled Workers, but release inputs must remain inspectable.
3. Align the shared Bun lockfile on one resolved `better-auth` version across workspaces, including
   nested resolutions, without editing Kit-owned files. Run `bun run validate:full`.

### Non-issuer release targets

An enrolled App may have a separate release target that does not issue Better Auth sessions,
such as an MCP Worker. In the Product-owned App `package.json`, declare its exact App-root
Wrangler filename beside `kitBetterAuth`:

```json
{
  "kitBetterAuth": "src/lib/better-auth.ts",
  "kitBetterAuthNonIssuers": ["wrangler.mcp.toml"]
}
```

Each entry names a Wrangler configuration file, not a path or environment. It applies to that
file's default target and every named environment. Unknown or duplicate names are rejected, and
at least one release target must remain an issuer. Omit the field when the App has one issuer
configuration or all its configurations issue sessions; their existing positive proof is unchanged.
Every unlisted target must still reach and prove the enrolled issuer. A listed target may use
the shared enrolled factory internally but must not introduce another issuer.

All targets, including listed non-issuers, must remain bundled and inspectable: Root builds and
scans their release inputs. For each non-issuer target Root starts a local Worker in an isolated
fixture environment and requires `404` without `Set-Cookie` for `POST /api/auth/sign-in/email`,
`GET /api/auth/get-session` and `GET /api/auth/ok`. The local probes cover synthetic origins and
configured `MCP_PUBLIC_URL` and `BETTER_AUTH_URL` origins. If `DB` is bound, Root migrates and
seeds the fixture database with a credential and checks that no session rows exist. No live
database or deployment is used. This is finite local evidence for those paths, origins and fixture
conditions, not proof of every possible route or deployed edge routing.

### Issuer fixture options

Root compares only the cookies the enrolled issuer emits on sign-in: each must appear once, with
the same value and attributes. An App may add its own unrelated cookies to that response; a cookie
whose name falls in an issuer cookie's family is refused.

If the App guards direct writes to `user.disabled`, for example with a trigger that projects an
account-state table, set `kitBetterAuthDisableUser` next to `kitBetterAuth`: one SQL statement,
with no `;` inside and exactly one positional `?` for the fixture User ID, using the App's own
disable mechanism. Root runs it in its isolated fixture databases and requires `user.disabled = 1`
while the issued session keeps its row, token, User ID and expiry, so the refusal proves the
disabled-User check. Without the field, Root runs `UPDATE user SET disabled = 1` and names the
field when that fails. A configured `assets.directory` must be a non-empty path to a directory, or
to nothing yet; Root replaces it with an empty scratch directory: do not build static assets to run
the gate.

If the App admits Users through product state, set `kitBetterAuthAdmitUser` next to
`kitBetterAuth`: one SQL statement, with no `;` inside and exactly one bind parameter for the
fixture User ID. A repeated `?1` is one parameter. The statement may only add product state, and
must not change any row of Better Auth `user`, `account`, `session` or `verification`, or the
schema. Root runs it after seeding the fixture User and credential, on every fixture database,
including each mounted target and the in-memory differential issuers. A mounted sign-in that
returns 401 or 403 names the field.

## Update hosted MCP tools, if used

- Remove `facts`, `denyFact` and `authorization.forOrganization` from `createHostedMcpWorker`.
  Tools receive `register(server, { identity, env, dispatch })`. See the
  [hosted shell](../../../packages/mcp/README.md#hosted-shell).
- Declare each operation a tool may call on the App the shell is composed with, with
  `authorization.hosted(app, () => { /* register the route */ }, { platformRole: true, headers })`.
  Omit `platformRole` unless the operation needs the hosted principal's Platform Role. Mount its
  Kit guards on the route as usual. A dispatch reaching an undeclared, unguarded or mis-wired route
  is refused before any handler runs. Pass the same App object to `authorization.hosted` and to the
  shell: a declaration never transfers to another Hono instance, even one sharing the router.
- In each tool, map validated arguments to the declared method and path, and designate the
  Organization from the validated input or a server default: `dispatch.fetch({ method, path,
  organizationId, body, query, headers })`. An Organization-free dispatch never acquires an
  Organization, and the outer `X-Org-Id` does not constrain it. For an Organization-bound dispatch,
  a nonempty `X-Org-Id` on the outer `/mcp` request must equal the designation. A Kit guard reads a
  path parameter named `orgId` on its own registration as the Organization selection: an
  Organization-free dispatch reaching such a guard is refused, and with a designation every matched
  `orgId` parameter must equal it. Name a Platform operation's target otherwise (for example
  `:targetOrgId`). Each `/mcp` request allows eight dispatches.
- `query` takes a string or an array per key: `{ tag: ['a', 'b'] }` sends `?tag=a&tag=b`.
- `headers` carries Product headers such as `Idempotency-Key`, only when every matched
  registration declares the name in `headers: ['Idempotency-Key']`; the Kit sets `X-Org-Id` and
  the JSON `Content-Type` itself. An undeclared name is `403` before any handler runs; a repeated
  or invalid name, or a value Fetch would rewrite, is `400`.
  Credential, selection, framing, hop-by-hop and client-address names (`Authorization`, `Cookie`,
  `X-Org-Id`, `Host`, `Content-Type`, `Origin`, `Forwarded`, `Sec-*`, `CF-*`, `X-Forwarded-*` and
  similar) cannot be declared: `authorization.hosted` throws when the App is built. Take header
  names from the tool code, never from tool input.
- `/authorize` is the consent path, not a hosted request: the Product identity port does its own
  I/O, then the Kit admits the live account in one batch. The D8 budget for hosted outer admission
  applies to `/mcp` requests.
- A refused dispatch returns its Kit status; an unavailable one returns `503`. Neither revokes the
  OAuth grant. Unavailable outer admission still returns `503` without revocation
  (`temporarily_unavailable` at `/token`).

## Replace the v0.8.x surface

| Removed in `v0.9.0`                                                                                                         | Replacement                                                                                                   |
| --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `authenticateKey`, `admitKeyScope`, global key gate                                                                         | `keyScope` hook on the instance                                                                               |
| `delegation`, `admitFence`, `admitDelegation`, `assertDelegationModule`, `organizationSelection`, global Impersonation gate | `impersonation` hook on the instance; `view(c).delegation`                                                    |
| `allEndpoint`                                                                                                               | Remove; register global middleware with `authorization.middleware(app, …)`                                    |
| `moduleFacts` descriptors                                                                                                   | `modules: true`                                                                                               |
| `defineAuthorizationFact`, `includeFacts`, `authorization.fact`                                                             | Product query in the handler, after the guards; `view(c)` for admitted facts                                  |
| `defineAuthorizationProjection`, `moduleAuthority`, `X-Authority-Fingerprint`                                               | Product precondition after `requireOrgContext()` ([pattern](#preserve-a-visibility-based-write-precondition)) |
| hosted `facts`, `authorization.fact`, `forOrganization`                                                                     | `dispatch` capability with a designated Organization                                                          |
| hosted `denyFact`                                                                                                           | `grantAdmission`                                                                                              |
| `ModuleAuthorizationFacts` (`@kit/auth/hono`)                                                                               | `modules: true`; read `view(c).organization.modules`                                                          |
| `AuthorizationFact`, `AuthorizationProjection`, `AuthorizationRow` (`@kit/auth/snapshot`)                                   | Remove; type Product query results in Product code                                                            |
| `HostedAuthorization` (the `authorization` argument of `register`)                                                          | `dispatch: HostedToolDispatch` from `@kit/mcp/hosted`, absent without `app` and `authorization`               |
| `authorizeHostedPrincipal` options `organizationId`, `facts`, `denyFact`, `admit`                                           | `authorizeHostedPrincipal({ db, principal })` returning `HostedAdmission` (below)                             |

- Move a `denyFact` barrier into `grantAdmission` before upgrading, so the denial stays in force
  without a gap. `grantAdmission` runs on resource requests and code/refresh exchanges, may perform
  its own I/O, and must return `true` to allow.
- A direct caller of `authorizeHostedPrincipal({ db, principal })` from `@kit/auth/snapshot` passes
  only the provider-verified principal and gets a `HostedAdmission`:
  `{ status: 'allowed', principal }` with a sealed `HostedPrincipal`, `{ status: 'denied' }` or
  `{ status: 'unavailable' }`. It no longer returns `organization`, `fact` or `forOrganization`: a
  tool designates the Organization for each Organization-bound dispatch. The helper no longer runs
  an `admit` policy or a `denyFact` barrier: with `createHostedMcpWorker`, move them into
  `grantAdmission`; outside the shell, enforce the same deny policy after an `allowed` result and
  before granting access.
- `PublicToolErrorCode` from `@kit/mcp` gains `UNAVAILABLE`; map a `5xx` dispatch to
  `PublicToolError('UNAVAILABLE')`. Code that switches exhaustively over the codes or keys a
  `Record` by them must handle it.
- A hosted client that selected its Organization only through the outer `X-Org-Id` header must now
  designate it from tool input or a server default.
- Fingerprints issued under `v0.8.1` stop matching. A client holding one gets the Product's new
  precondition response and must read again.
