# @kit/auth

Authentication primitives and integration surfaces; it does not own product-specific identity policy.

## Entry points

- `@kit/auth`: environment, sessions, keys and organization access helpers.
- `@kit/auth/schema`: authentication database tables.
- `@kit/auth/factory`: Worker authentication factory and email integration.
- `@kit/auth/oidc-provider`: optional OpenID provider composition and administration helpers.
- `@kit/auth/oidc-client`: optional confidential OpenID client that returns a verified identity.
- `@kit/auth/passkeys`: optional passkeys for existing Users.
- `@kit/auth/react`: React authentication forms and helpers.
- `@kit/auth/hono`: Kit request authorization and Hono guards.
- `@kit/auth/snapshot`: hosted principal admission, a read-only session probe, and
  `attestRequestSession`, which reads the User's credential generation in the statement that
  finds the session live.
- `@kit/auth/hosted-dispatch`: in-process dispatch capability for the hosted MCP shell.
- `@kit/auth/testing`: Better Auth session fixture for Node tests only.
- `@kit/auth/repos/*`: individual repository modules under `src/repos/`.
- `@kit/auth/repos/memory-d1`: explicitly unavailable as a public export.

## Composition

- Kit dependencies: `@kit/core`, `@kit/db`; optional peers `@kit/email`, `@kit/ui`.
- Known consumers: `apps/example-api`, `apps/example-web`, `packages/mcp`, `packages/notifications`.
- Caller rules: [architecture decision](../../docs/kit/architecture/adr/0003-multi-tenant-rbac-modules.md).

## Authenticated business tests

Use `createTestSessionCookie` from `@kit/auth/testing` for business tests that need a
real session but are not testing sign-in. Seed the User and any Organization and
membership in a disposable SQLite-backed D1 or local D1 database. Pass the same
fixture database, secret, base URL, optional cookie settings and schema as the App:

```ts
import { createTestSessionCookie } from '@kit/auth/testing'

const cookie = await createTestSessionCookie(authOptions, {
  userId: fixtureUser.id,
  activeOrganizationId: fixtureOrganization.id,
})
const response = await app.request(`/api/orgs/${fixtureOrganization.id}`, {
  headers: { Cookie: cookie },
})
```

Better Auth writes the session and returns the signed `Cookie` header without
requiring a password or running scrypt. `activeOrganizationId` is optional session
state, not an Organization selector or a grant; keep the route's `orgId` or
`X-Org-Id` and the real guards. The helper does not run sign-in policies or
first-session side effects. Keep the real HTTP sign-in and scrypt in `CP-AUTH-*`
and seed tests. Only import this entry from test files or `*.test-support.ts`
fixtures, run it with `NODE_ENV=test`, and use synthetic data and a test secret.

## Factory construction

Call `createBetterAuth` from `@kit/auth/factory` for each request and never keep the handle across
requests. The call reads its options once and checks the configuration (secret, trusted origins,
e-mail, base URL, Google sign-in), throwing on an invalid one. The Better Auth instance, its
database, the provider composition and the plugins are built on the first use of the handle, once
per call. Request authorization reads only the session cookie issuer recorded on the handle, so a
request that does not reach Better Auth never builds it. An error thrown while building, by Better
Auth or by the provider composition, surfaces on that first use: a route that never uses the
instance does not fail on it. The factory requires `better-auth` and `@better-auth/core` at the same
exact version.

### Password sign-in opt-out

The native email/password routes are on by default. To turn them off for a Deployment, set
`DISABLE_PASSWORD_AUTH = "true"` in its tracked Wrangler `[vars]` or `[env.<name>.vars]` and
spread `betterAuthOptionsFromEnv(env, baseURL)` into the enrolled factory call. Use the quoted
string, not a TOML boolean. Other environments retain their own settings. For a direct factory
call, the corresponding option is `disablePasswordAuth: true`.

The Auth mount returns 404 for email/password sign-in, email/password sign-up, requesting or
completing a password reset, and changing a password. Public sign-up does not reopen those
routes. Google sign-in, configured magic links and existing sessions are independent of this
setting. Existing password records are not deleted.

Before opting in, verify a non-password sign-in for the intended Users. Remove password forms
and reset links from the Product UI and stop any Product-owned password provisioning or reset
flows. The option only governs the Kit's native Auth mount; it does not configure Google or
change Product onboarding. Root proves the mode declared in each enrolled Worker environment
without contacting Google or sending mail.

### Redirect targets

The mount keeps redirects on trusted origins. It refuses a `callbackURL`, `errorCallbackURL`,
`newUserCallbackURL` or `redirectTo`, in a body or a query, when a browser following the redirect
built from it would leave the trusted origins. A relative target is judged by the URL a browser
resolves, not by its spelling. Server calls through `auth.api` carry no request origin, so only
their relative targets are checked. The factory handler refuses with HTTP 403 and the code
returned for an untrusted origin, such as `INVALID_CALLBACK_URL`; `createBetterAuthHandler` keeps
its own responses for password sign-in and e-mail sign-up. A relative `Location` the mount returns
must resolve on the request origin; otherwise the factory handler answers HTTP 403
`INVALID_REDIRECT_URL` without a redirect. Absolute redirects keep the trusted-origin check; the
OpenID provider redirects only to the `redirect_uri` registered by its clients. Pass the App's own
pages, including the OpenID `loginPage` and `consentPage`, as same-origin paths or absolute URLs
on a trusted origin.

## Better Auth throttle

Mount the Kit throttle using the [Better Auth mount contract](../../docs/kit/product-consumer-contract.md#better-auth-mount).
`throttleBetterAuthRequest(db, input): Promise<BaThrottleSettlement | undefined>` returns
an optional settlement `(response: Response, auth: BetterAuthLike) => Promise<void>`.
In the same handler and request, save `const settle = await throttleBetterAuthRequest(...)`,
then call `const response = await auth.handler(request)` and complete normal response handling.
Call `await settle?.(response, auth)` with the final response before returning that response.
The existing shared wrapper needs no action; ignoring settlement keeps the stricter charge.

Only an exact password sign-in admitted before a 2xx/3xx response issues a new session cookie
can repay its IP charge, never its e-mail or session charge. Settlement cannot reopen a bucket
already full at admission. If the refund store fails, preserve the response; the Kit retains
the charge and logs `ba_address_refund_failed`.

Pass the same `auth` handle in the throttle input; the shared wrapper does. With the
[OpenID provider](#openid-provider-opt-in), discovery, signing-key reads and client-authenticated code exchanges then spend
[their own budgets](../../docs/kit/auth-abuse-response.md#openid-server-requests) instead of the
address and session budgets of the people signing in.

Google redirect starts and callbacks have separate address budgets; the session budget remains
in force. The [auth abuse runbook](../../docs/kit/auth-abuse-response.md) describes the exact
request classification, limits and D1 operations.

## Auth e-mail rendering

Products can set `emailConfig.render` on `createBetterAuth` from
`@kit/auth/factory` to customize magic-link and password-reset e-mails. The
optional function receives `{ kind, to, url, locale, productName, expiresInSec }`:

- `kind` is `'magic-link'` or `'reset-password'`, and `to` is the recipient.
- `url` is the token link, `locale` is the resolved `'en'` or `'fr'` (including
  the configured fallback), and `productName` is the configured display name.
- `expiresInSec` is the effective token lifetime in seconds. The defaults are
  300 for magic links and 3600 for password resets. A zero override uses the
  default, matching Better Auth.

The Kit resolves the recipient's locale and validates the token link against
the existing `allowedOrigins` / `allowLoopbackHttp` policy before calling
`render`. If that policy rejects the URL, the send fails without calling it.
Return `{ subject, text, html }` as strings, or a promise for that object. The
Kit passes the three strings unchanged to the same `EmailPort`, keeping the
original recipient. A throw, rejected promise, or invalid result fails the send
with `AUTH_EMAIL_RENDER_FAILED`. The Kit does not send a fallback message or
expose the original renderer error.

Escape values for the output context. Never log the token URL or put it in
`subject`: the development and test log port logs subjects verbatim. Include
the link only in `text` and `html`.

Keep the renderer fast and free of I/O; use it only for template work. It runs
in the existing send path. Slow rendering can widen the existing response
timing difference between reset requests for known and unknown accounts.

Omit `render` to use the Kit's default templates. Set `emailConfig.presentation`
to an `EmailPresentation` created by `createEmailPresentation` from `@kit/email`
to customize their visual identity and footer; without it, the presentation is
neutral. The configured `productName` remains the name used in message copy.
App-sent e-mails such as invitations and welcome e-mails do not use this hook
or automatically inherit this configuration.

## API key scopes

New keys must explicitly store a comma-separated selection of `read`, `write` and `admin` in `scopes`. The scopes are independent: `admin` does not imply `read` or `write`. The migration backfills existing keys with all three scopes. Malformed stored scope strings grant no scopes.

Each key also has `rest`, `mcp`, or both surfaces, distinct from its scopes. They are stored in the
same `scopes` column as `surface:rest` and `surface:mcp` entries, for example
`read,write,surface:mcp`. A legacy value without surface entries allows REST only; a key without
`rest` receives `403` on REST routes. Use `encodeApiKeyScopes(scopes, surfaces)` when issuing keys
and `parseApiKeyScopes` / `parseApiKeySurfaces` to read them, from `@kit/auth`. The Product chooses
the default surfaces for new keys; hosted MCP key admission is separately opt-in.

Configure `createRequestAuthorization` with `db`, `auth`, and an optional synchronous
`keyScope({ method, path }, scopes)` allowlist. Without the hook, all API keys are denied.
Kit consults it for every matched terminal registration before any identity is projected.
A key scope never substitutes for Organization or Role checks.

On the served App, register actual middleware before any Kit guard with
`authorization.middleware(app, () => app.use('*', middleware))`. Hono reports both
`app.use` and `app.all` as `ALL`. Only the recorded registrations matched before the
first Kit guard are exempt; all other `ALL` registrations count as terminal even
if they reuse the same function or fall through. Never mark an operation as middleware.

Mount the appropriate guard on each protected route and `betterAuthMount` on Better Auth.
Set `modules: true` (and apply the RBAC schema) before creating a Module guard. Read the
admitted stages via `authorization.view(c)`; App policy and business SQL run after admission.

For an API key, `view(c).identity` is `{ method: 'api_key', subject, organizationId, scopes, keyId }`.
`keyId` is the `api_keys` row ID of the key that authenticated the request, never its value or
hash. Use it to tie a write to the exact key, for example to scope idempotency or fill an audit
field, including while the subject holds two live keys during a rotation. A guarded App route
dispatched from the hosted MCP key route reads the same field for the same key.

## Organization representation

Apply the `organization_representation` and `organization_representation_confirmation`
core schema modules and retain the audit and RBAC sets. Configure
`impersonation.organizationRepresentation: { appId }` on `createRequestAuthorization`
with a stable, server-owned App ID. Configure that same ID in
`setOrganizationRepresentationApp` on the server; a missing or disabled row does not
permit starts. Keep App identity configured when disabling an App so its ended sessions
still have the recovery path. Never derive the App ID or enablement from a request.

Use the same App ID when composing confirmation, start, return and the App-aware
V1 start (`startImpersonationSessionForApp`). Apps without the representation
composition keep `startImpersonationSession`.
Require a personal browser session and explicit actor confirmation of the displayed App,
Organization, subject and read-only mode. A pending confirmation is bound to the session
and tuple, replaced by a later confirmation for that App and session, expires after five
minutes, and is consumed atomically on successful start. A live or ended representation
owns recovery in its App until an expected-ID return. Keep other Apps' V1 paths unchanged.

Mark only authorized, side-effect-free Organization GET operations with
`organizationRead: true` in the all-matched-route Impersonation policy. Mount a Kit
Organization guard before the handler, and scope Product policy and SQL to the admitted
subject and Organization. `/api/me`, expected-ID return and native sign-out are recovery,
not business reads. The Kit records the business attempt before dispatch.

For inactivity renewal, reserve a dedicated read operation for an intentional actor
interaction, declare `organizationRead: 'interactive'`, and call
`authorization.markInteractiveOrganizationRead(c)` **after** all Kit guards and
Product business checks admit it. Do not share that operation with polling, automatic
refresh, prefetch, retries or keepalives. A client flag or timestamp is not proof of
intent. Kit renews a marked successful read once, including an admitted conditional
read that returns `304`, on the database clock and only while the original attachment
remains eligible and unexpired. A refused response, speculative fetch or recovery route
cannot renew.

Full requirements: [Organization representation in D15](../../docs/kit/architecture/adr/0003-multi-tenant-rbac-modules.md#organization-representation).

## Account state

The Product decides who may call `disableAccount` and `enableAccount` from
`@kit/auth/repos/account-state`; both require the acting User and Organization,
and check that actor and target belong to that Organization. Disabling a User
revokes their existing sessions; enabling does not restore them. State is
Deployment-wide for that User, including their memberships in other Organizations.
When the audit set is mounted, pass its audit option to record the change.

When the OpenID provider is enabled, authorize the operation first, then await
`endOidcUserSessions(auth, targetUserId)` **before** calling `disableAccount`.
The latter deletes sessions directly and cannot trigger provider logout hooks.
Apply the same ordering before any other direct session deletion. Do not continue
to direct deletion if the Kit logout call fails.

The request snapshot owns the live active-account check for sessions and API keys.
An Organization-bound key is governed by its owning User and membership in its bound Organization.
Missing or disabled Users are refused; an unreadable snapshot fails closed. Better Auth keeps the
separate account guard on its native endpoints. Apply the account-state schema migration before deploying.

### Session credential generation

The Kit stores on each session the credential generation its creation verified: at sign-in, the
value read before the password check; at sign-up, the generation of the credential that request
wrote; otherwise the current one. Native session reads and request snapshots require that it still
matches the User's generation in the same read. MCP session attestation returns that matching
stamp. Raising the generation ends the User's sessions: a password write, disabling the User, or
the [grant retirement statement](../mcp/README.md#retire-hosted-grants). Enabling a User again does
not make old sessions valid.

A password change ends all other sessions in the same guarded write as the new password; a change
refused or failing before that write commits ends none. With `revokeOtherSessions` omitted or
false, the Kit keeps the initiating session and updates its stamp in that write. With the option
set to true, Better Auth returns a replacement session cookie. After the write commits, Better
Auth's session delete hooks notify OpenID relying parties of the ended sessions, best effort and
within those hooks' limits (up to 100 sessions per deletion). Password reset ends all sessions. The
factory keeps Better Auth's cookie cache off and sets no secondary storage: a session served from
either would skip the check.

#### Cut over to v0.26.0

Prepare the [Kit `core` schema sync](../../docs/kit/kit-schema-sync.md) and identify every Worker
that shares the Better Auth D1 in the Deployment, including the API, identity ticket API and
hosted MCP Worker where used. If retiring hosted grants, [prepare the HTTP witness before the pause](../mcp/README.md#retire-hosted-grants).
Then, in this order:

1. **Pause and drain.** Apply the [edge barrier](#pause-and-drain-the-fleet) before changing
   the schema or switching any Worker.
2. **Apply the migration.** Apply `session_credential_generation` to that Deployment's D1.
   Existing sessions have the default stamp `-1`, which v0.26.0 does not accept. Do not backfill
   session stamps.
3. **Switch the fleet.** Deploy v0.26.0 to every Worker that shares that database.
4. **Verify routing.** Check that every Worker serves only the intended build, with 100% of its
   traffic on that version and no routes still serving the previous one. An uncached
   [version check](../../docs/kit/deploy-verify.md) can confirm the build; a single response does
   not prove that a gradual rollout is complete. If any Worker has not switched, stay paused.
5. **Retire hosted MCP grants**, if used, for all Users in that Deployment while still paused.
   Follow [Retire hosted grants](../mcp/README.md#retire-hosted-grants).
6. **Reopen** using the last step of the [edge barrier procedure](#pause-and-drain-the-fleet).
   Users sign in again, then affected MCP clients authorize again.

#### Pause and drain the fleet

The [starter's maintenance page](../../apps/starter-api/README.md#optional-maintenance-mode) does not replace this procedure.
The edge barrier is a Cloudflare
[zone WAF custom rule](https://developers.cloudflare.com/waf/custom-rules/) with action **Block**
in each affected zone. It stops public traffic to the fleet, including session issuance and use,
OAuth and identity-ticket traffic, except for the checks below.

During cutover or rollback, if a Worker secret changes, repeat the
[routing check](../../docs/kit/deploy-verify.md#routing-after-a-worker-secret-change)
before the next step and keep the barrier in place.

1. **Cover every entrance.** Include every hostname and custom domain on the Workers sharing
   the auth database (web, API, identity ticket and MCP), and any public relay into them.
   Include [Preview URLs on custom domains](https://developers.cloudflare.com/workers/previews/custom-domains/)
   if they reach the fleet or share its auth database. Your zone rule does not cover
   [`*.workers.dev`](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/),
   including its Preview and [Version URLs](https://developers.cloudflare.com/workers/versions-and-deployments/version-urls/).
   Disable entrances outside the affected zones or block them separately. Keep every block in
   effect through redeploys.
2. **Allow only unauthenticated checks.** Limit the operator exception to exact, read-only
   `GET` routes for `/health` and the uncached [version check](../../docs/kit/deploy-verify.md),
   without query parameters. Neither handler may resolve or issue credentials or write state.
   Scope the exception to the operator's IPv4 and IPv6 egress addresses; the default route
   may use IPv6. Do not let an earlier rule exempt traffic from the maintenance block.
   Reject requests with truncated headers or credential headers even on these paths.
   For `Cookie` and `Authorization`, match header names with
   `any(lower(http.request.headers.names[*])[*] in {"cookie" "authorization"})`.
   An absent header gives a [missing value](https://developers.cloudflare.com/ruleset-engine/rules-language/values/#missing-values),
   not `len(...) == 0`. See the [Rules language array syntax](https://developers.cloudflare.com/ruleset-engine/rules-language/values/#arrays).
3. **Stop internal traffic.** The zone WAF does not stop Cron Triggers, Queue consumers,
   Workflows, service bindings or
   [same-zone Worker subrequests](https://developers.cloudflare.com/waf/feature-interoperability/#key-interaction-rules).
   Suspend these paths if they issue or use credentials, write authentication state, or make
   session-derived writes. Confirm that no new work can start on suspended paths; a
   [Cron Trigger change](https://developers.cloudflare.com/workers/configuration/cron-triggers/#2-update-configuration)
   can take up to 15 minutes. A Cron that only
   [purges expired rate-limit buckets](src/repos/rate-limit.ts) can keep running: it does not
   touch sessions, generations, accounts or grants. Record why each remaining job is safe.
4. **Verify and drain.** Wait at least 120 seconds after enabling the last block; propagation
   is not simultaneous. Sweep every route twice from at least two network egress points.
   Confirm the edge blocks non-check routes even without credentials and permits the anonymous
   checks only from the allowed IPv4 and IPv6 egress. Also probe the check routes with credential
   headers from the allowed egress and without credentials from an unlisted egress: both must
   be blocked. Confirm the maintenance rule acted in
   [WAF Security Events](https://developers.cloudflare.com/waf/analytics/security-events/) when
   those events are available; an App refusal is not proof of an edge block. Wait for in-flight
   requests and relevant jobs to finish and close authenticated streams before proceeding.
5. **Lift the barrier last.** Keep it in place until the intended builds are serving and any required
   [hosted grant retirement data checks](../mcp/README.md#retire-hosted-grants) pass. Reopen only
   verified routes and keep fixed-version URLs closed. Disable the zone rule last and keep it
   saved for rollback. When following the linked retirement procedure, run its HTTP witness
   immediately after reopening. Resume paused jobs after the required checks pass.

#### Roll back to v0.25.0

v0.25.0 does not check the session stamp. For a code-only rollback, leave the additive schema
in place. If retiring hosted grants, [prepare the HTTP witness before the pause](../mcp/README.md#retire-hosted-grants).
Then use the same [edge barrier and drain](#pause-and-drain-the-fleet):

1. **End sessions before switching Workers.** Follow [End sessions during maintenance](#end-sessions-during-maintenance)
   using the current API App and the same remote D1.
2. **Retire hosted MCP grants**, if used, for all Users while still paused and before switching
   Workers. Use the [rollback instructions for the generation update](../mcp/README.md#retire-hosted-grants).
3. **Switch and verify** every Worker. Keep the barrier in place until every route serves
   only the intended v0.25.0 build. Then follow the [reopening step](#pause-and-drain-the-fleet).
   Users sign in again and affected MCP clients authorize again.

For a data rollback, follow [Recover a migration](../../docs/kit/deploy-cloudflare.md#recover-a-migration-d1-time-travel)
and complete [auth reconciliation after the restore](#reconcile-authentication-after-a-d1-restore)
before reopening.

#### End sessions during maintenance

With the OpenID provider enabled, use a trusted server-side operation in the API App that runs
the provider against the affected database and is compatible with its schema. Enumerate the
distinct `user_id` values in `session` and await `endOidcUserSessions(auth, userId)` from
`@kit/auth/oidc-provider` for each before any direct session deletion. The helper deletes those
sessions and runs the provider's logout hooks. If a call fails, stay paused
and resolve the failure rather than substituting a raw delete. Review the
[provider's logout limits](#openid-provider-opt-in): notifications are best effort and bounded;
the helper does not confirm delivery or complete refresh-token revocation.

Without the OpenID provider, run `DELETE FROM session` on the remote Better Auth D1 from the
API App. In either case, verify that `session` is empty before proceeding.

#### Reconcile authentication after a D1 restore

A D1 bookmark restores both User generations and session rows, but not hosted MCP OAuth KV.
Follow [Recover a migration](../../docs/kit/deploy-cloudflare.md#recover-a-migration-d1-time-travel);
the [bulk grant retirement command](../mcp/README.md#retire-hosted-grants) alone is not enough.

A maintenance window is one uninterrupted [edge barrier](#pause-and-drain-the-fleet).

1. **Open the window.** [Pause and drain the fleet](#pause-and-drain-the-fleet). Before the first
   restore, take a fresh export of `SELECT id, credential_generation FROM "user"` from the
   current remote D1. Verify the export and store it with the cumulative recovery record
   outside D1, with restricted access.
2. **Restore while paused.** Keep that export unchanged through every retry, undo, or
   additional restore in the window. Read the restored generations, but never replace the
   export with one from the restored database. If the bookmark predates `credential_generation`,
   apply that `core` migration and use the initialized generation as the restored value.
3. **Raise generations.** If using hosted MCP, [verify MCP routing and D1](../mcp/README.md#verify-mcp-routing-and-d1)
   before raising generations. Match by User ID. Use the higher of the window's exported generation
   and any verified upper bound in the recovery record. For an ID absent from the export,
   require a separately verified pre-restore upper bound. Set the generation strictly above
   both the bound and the restored value, within the safe integer range. Keep verified bounds
   in the recovery record. Do not backfill session stamps. Clearing an existing exclusion also
   requires the historical evidence in step 4.
4. **Reconcile unmatched Users.** Record restored IDs without a verified bound and keep them
   disabled. Reapply these exclusions after every restore. To clear an exclusion, record a
   separately verified upper bound covering the history that led to the exclusion, with its
   source. Do not infer this bound from a disabled or restored row, even if it is in a newer
   export. Before clearing, set the generation strictly above the historical bound, the
   window's exported value if present, and the restored value. If the historical bound cannot
   be verified, keep that ID disabled; the window may reopen for other Users. Re-enrollment
   must use a new ID. Record verified bounds for exported IDs now absent and leave those IDs
   absent unless deliberately reconciled.
5. **Verify and reopen.** Check the written generations and recorded dispositions. Apply the
   schema required by the serving Workers and verify the fleet. If any serving build does not
   check the session stamp, [end all restored sessions](#end-sessions-during-maintenance)
   before reopening. If using hosted MCP, repeat the [routing and D1 check](../mcp/README.md#verify-mcp-routing-and-d1).
   Follow the [reopening step](#pause-and-drain-the-fleet). After reopening, any
   later restore, including undo, starts a new window and requires a fresh export.
   Keep the cumulative recovery record.

## OpenID provider (opt-in)

First-party web Apps on different origins use it for single sign-on. It is an
authorization server separate from the hosted MCP shell, which does not become a
general identity provider; an OIDC identity grants no MCP authority.

The pinned Better Auth 1.7.30 uses `redirect: 'manual'` for back-channel
logout delivery on Workers. Delivery remains best effort; see the limitations
below.

When OIDC is enabled, the provider requires `better-auth`, `@better-auth/core`, and
`@better-auth/oauth-provider` at exactly `1.7.30`; an instance checks this when it initialises its
context, after its first use. Do not override Better Auth's exact `better-call` dependency.
Sync and apply the opt-in `oidc_provider` schema set (including
`better_auth_oidc_fresh_login`) before deploying, in addition to the sets
required by the Better Auth mount. Use the canonical physical D1 `session`
table on the same binding as Better Auth; a renamed session table is not
supported by the OIDC provider. The normal factory import does not require the
provider peer; import `@kit/auth/oidc-provider` only in a Worker enabling it.

### OIDC private JWK encryption

The migration stores bytes; it does **not** encrypt private JWKs. Better Auth's JWT
plugin encrypts them with the Better Auth secret before storage. Keep private-key
encryption enabled and protect the secret; losing it makes stored keys unreadable.

Create the provider configuration **for each request**, binding the Worker's
execution context rather than retaining one from another request:

```ts
import { createBetterAuth } from '@kit/auth/factory'
import { createOidcProvider } from '@kit/auth/oidc-provider'

const auth = createBetterAuth({
  database, secret, baseURL, trustedOrigins,
  oidcProvider: createOidcProvider({
    loginPage: '/login',
    consentPage: '/consent',
    claims: async ({ user }) => ({ 'https://example.com/claim': user.id }),
    waitUntil: (promise) => c.executionCtx.waitUntil(promise),
  }),
})
```

The App owns the login and consent pages and the Better Auth provider client
plugin needed to resume authorization. The issuer is `<auth-origin>/api/auth`,
where `<auth-origin>` is the scheme and host of `BETTER_AUTH_URL` (which may already include `/api/auth`).
Serve discovery at `{issuer}/.well-known/openid-configuration` through
`auth.handler`. Do not publish it with Better Auth's standalone metadata
helpers, which bypass the Kit's discovery policy. The hosted MCP shell retains
its own reserved paths and OAuth server. Do not expose this provider at the root
RFC 8414 metadata path, or accept one server's tokens at the other.

The provider has no OIDC signup page, even when `allowPublicSignup` enables
ordinary sign-up. Discovery served by `auth.handler` omits `create`.
`prompt=create` returns `invalid_request` with `state` to the registered
redirect URI. Duplicate form `prompt` fields are rejected without redirecting.
Apps should treat `create` as unsupported and key automatic resume on the authorization
transaction, not on the signed query or its signature, which can change on retry.

Use `registerOidcClient(auth, { headers, redirectUris, firstParty, ... })`
from the same entry only in server code after checking administrator permission
and request Origin. The response contains the client secret once; store it
securely on the confidential web client. Setting `firstParty: true` skips
consent; only the App may make that decision. Authorization uses exact redirect
URIs, authorization code and PKCE S256. The fixed query string of a registered
redirect URI cannot include `code`, `state`, `iss`, `error`, `error_description`
or `error_uri`. The provider appends these authorization response parameters
itself. Replace existing redirect URIs that use these keys; the provider rejects
them even if already registered.
If a request omits `scope`, Better Auth uses the client's registered scopes; those scopes must
contain `openid` for an OpenID request. Dynamic registration, CIMD, refresh
tokens, `offline_access`, pairwise subjects and front-channel logout are not
supported. Revisit session revocation and logout semantics before enabling
refresh tokens or `offline_access`.

The access-token session foreign key uses `ON DELETE CASCADE`, deliberately
deviating from Better Auth's upstream `SET NULL`: deleting a session removes its
associated access-token rows. This does not revoke self-contained tokens already
accepted by a relying party without provider revalidation.

Revoking an already-invalidated token may return HTTP 400 from Better Auth
1.7.30; the relying party should treat that token as revoked.

`endOidcUserSessions(auth, userId)` atomically deletes the user's sessions and
then invokes Better Auth's back-channel logout hooks for at most the 25 most
recent sessions. Notifications are best effort and truncated beyond that bound.
If logout planning or the session snapshot fails, the result reports
`success: true` and `coverage: 'unknown'`; do not interpret that as complete
notification coverage. Its `truncated` value is a boolean when coverage is
known, and `null` whenever planning fails.
Unsupported refresh scopes skip only the affected session and report unknown coverage.
On D1, planning deduplicates session/client pairs but still copies live refresh
rows one for one so the provider can revoke eligible tokens by ID after deletion.
Refresh revocation runs in batches. If a batch fails, the provider logs the
failure and still attempts notification. Other batches are attempted, but some
tokens may remain unrevoked; the result does not report revocation write success.
The Kit's D1 factory registers its own adapters, so deferred effects run on the
database that planned the logout. There is no public way to register a custom
transaction adapter, so when logout runs inside one, the session is deleted but
deferred revocation and notification are skipped, logged, and reported as unknown coverage.
Call `endOidcUserSessions` before `disableAccount` or any other direct session deletion: once
sessions are deleted directly, the provider cannot run those hooks for them.
Better Auth's native bulk session revocation paths are not a substitute.

To finish a logout that was decided earlier, for example in deferred work, pass the sessions it
targeted: `endOidcUserSessions(auth, userId, sessionIds)`. Only the listed sessions that still
belong to `userId` end, so a later sign-in stays signed in. Planning, the 25-session notification
bound and `truncated` then apply to that selection as a whole; call the helper once per user, not once
per session. Duplicate, already-ended and other users' IDs have no effect.

- Capture the `session.id` values of the user, not tokens, at the decision point: read them in the
  same D1 batch as the write that decides the logout. Reading them when the deferred work runs
  would include later sign-ins.
- Store the captured list with the work and reuse it unchanged on retry. Store an empty list as
  `[]`: it ends no session. An omitted argument ends every session of the user, while an
  explicit `undefined`, `null` or malformed list is rejected before any deletion.
- A selected logout does not block sign-in. If the user must also lose future access, enforce
  that separately. Keep the unselected call when every current session must end.

Register a public HTTPS `backchannelLogoutUri` and optional
`postLogoutRedirectUris` for each client. The provider schedules notifications
with the supplied `waitUntil`; delivery is best effort, has a timeout and is
not retried. RP-initiated logout can end a browser session too. Clients must
validate logout tokens, keep RP sessions short and periodically revalidate with
the provider using `prompt=none`. Locally verified access tokens remain usable
according to their expiry; logout is not an atomic global revocation guarantee.

### Login method guidance

When the provider receives `prompt=login` or `max_age`, it issues an
authorization code only with qualifying evidence for the selected session.
`prompt=login` and `max_age=0` require a password sign-in at or after the
authorization attempt started. Positive `max_age` limits the age of that sign-in.
If both constraints apply, both must pass. Age is measured from the password
session's `createdAt` (not the instant credentials were verified or the cookie
was refreshed), at the final successful proof read before code persistence.
That read is not atomic with code persistence. Magic link, social sign-in,
passkeys and sign-up do not qualify. Existing sessions are not backfilled. Requests without
a freshness constraint do not require password evidence.
Keep clocks synchronized across all hosts serving the issuer. Clock skew can
make a continuation look expired or make password evidence look future-dated;
the provider denies in either case.

Offer password sign-in and use the Better Auth provider client plugin to pass the
signed `oauth_query` unchanged. Magic-link send, social and passkey sign-in return
HTTP 400 `OIDC_PASSWORD_REQUIRED` for a verified constrained request; they do
not start those flows. Accepting consent for a constrained request does not
write new consent before its session passes the eligibility check. A later
failure at code issuance can still leave consent written after that check;
existing consent may let an eligible session skip the consent screen.
Re-entering `/oauth2/authorize` with a capsule authenticated by the current
or a retained key starts a new attempt and keeps the original freshness
constraints, even after expiry. Any stricter `prompt` or `max_age` on the new
request also applies. Only the current key can authorize a continuation.

Ineligible sessions normally return to login. With `prompt=none`, the relying
party receives `error=login_required` instead. A denial at code issuance returns
`invalid_request` without a code.

The Kit returns HTTP 409 `OIDC_RESTART_REQUIRED` for an invalid or expired
signed continuation during sign-in, continue, or consent acceptance, and when
a nested authorization requires a restart. The response is not cacheable and
carries neither an auth cookie nor a redirect. Start a new authorization at
the relying party rather than retrying with the same `oauth_query`. During
an upgrade, serve both authorization and continuation traffic on one Kit version,
and restart **all** pending pre-upgrade authorizations, including those without
freshness constraints.

Relying parties must generate fresh `state`, `nonce`, and PKCE verifier and
S256 challenge for each attempt, including restarts, and validate the
authorization response and ID token against that attempt. Continuations are not
single-use. The provider enforces only constraints it receives; a browser-carried
request can change before it reaches the provider. If the relying party requires
freshness, it must check `auth_time` against its own timing policy. The provider
emits `auth_time` as session `createdAt` rounded down to seconds, `acr` as `"0"`,
and no `amr`. These claims do not prove which authentication method was used;
checking `auth_time` cannot recover a missing password requirement.

## OpenID client (opt-in)

A Worker App uses it to send a browser to one OpenID issuer and receive a verified identity. It is
separate from the [provider](#openid-provider-opt-in): the issuer App registers clients and signs
people in, while the client App decides what an identity means locally
([ADR-0035](../../docs/kit/architecture/adr/0035-optional-oidc-client.md)). An App that does not
create a client keeps its own sign-in unchanged.

Install `openid-client` next to `better-auth` in the App and import `@kit/auth/oidc-client` only in the Worker that uses
it. No schema set is needed.

```ts
import { createOidcClient } from '@kit/auth/oidc-client'

const client = createOidcClient({
  issuer: 'https://auth.example.com/api/auth',
  clientId: env.OIDC_CLIENT_ID,
  clientSecret: env.OIDC_CLIENT_SECRET,
  callbackUrl: 'https://app.example.com/sign-in/callback',
  secret: env.OIDC_ATTEMPT_SECRET,
  allowReturnTo: ({ pathname }) => pathname.startsWith('/app/'),
  defaultReturnTo: '/app',
})

app.get('/sign-in/start', (c) => client.start(c.req.query('returnTo')))
app.get('/sign-in/callback', (c) =>
  client.complete(c.req.raw, (result) => {
    if (result.status !== 'verified') {
      const query = new URLSearchParams({ reason: result.status, returnTo: result.returnTo })
      return c.redirect(`/sign-in?${query}`)
    }
    return applyAppPolicy(c, result.identity, result.returnTo)
  }),
)
```

### Client configuration

- `issuer` is the exact issuer identifier; for the Kit provider, `<auth-origin>/api/auth`. Discovery,
  the authorization response and the ID token must all name it, so a multitenant authority such as
  Microsoft Entra needs its tenant-specific issuer.
- `callbackUrl` is the exact redirect URI registered at the issuer, without query, fragment or
  explicit default port. A response received at another origin or path is `mismatched`.
- Both URLs require HTTPS, including for local development.
- `clientSecret` is sent only to the token endpoint, with `client_secret_basic`, the method
  `registerOidcClient` assigns.
- `secret` seals the attempt cookie: at least 32 random characters, server-only. Rotating it ends
  the attempts in progress.
- `allowReturnTo` receives a destination already limited to the App's origin. A refused, foreign or
  very long one becomes `defaultReturnTo`.
- `scopes` defaults to `openid email profile`.
- `fetch` replaces the global one to reach the issuer, for example through a service binding.

`start` makes a new state, nonce and PKCE verifier each time and rejects with a short error if the
issuer cannot be reached; handle it like any other App error. `start(returnTo, { reauthenticate: true })`
asks the issuer to authenticate the person again even if its session is open. `complete` returns the policy's
response, made non-cacheable, with the attempt cleared.

### Outcomes

| Status       | Meaning                                                                         |
| ------------ | ------------------------------------------------------------------------------- |
| `verified`   | The issuer's signed ID token passed every check for this attempt                |
| `cancelled`  | The issuer reported `access_denied`                                             |
| `expired`    | The attempt is more than ten minutes old; `returnTo` is kept for up to an hour  |
| `mismatched` | No attempt in this browser matches: forged, reused, or received elsewhere       |
| `failed`     | The issuer refused, was unreachable or returned an invalid response; see `code` |

Offer a link to the start route with `returnTo` after any failure. Do not restart automatically:
a persistent failure would loop. `code` is a single word from the issuer or the library, never a
message, token or claim. Never log the callback URL, which carries the authorization code.

Each attempt has its own cookie, so tabs, and Apps sharing a hostname, do not affect one another.
A reused callback finds no cookie; if the cookie is restored, the issuer refuses the spent code and
the outcome is `failed`. An abandoned attempt's cookie expires after an hour.

### App responsibilities

- Resolve the local User from `identity.issuer` and `identity.subject` together. Email, name and
  other claims can change and never prove that two accounts belong to the same person.
- Decide admission, then open any session through a supported sign-in path, such as
  [a bound User](#sign-in-an-existing-user). The client creates no User, session, membership or
  grant.
- Return only what the browser needs from the policy. Provider tokens are never returned to it.
- Limit request rates on the start and callback routes; both make requests to the issuer. The Kit
  provider [counts exchanges per client](../../docs/kit/auth-abuse-response.md#openid-server-requests),
  so an unlimited callback route lets one visitor spend the App's whole allowance.
- Check `identity.claims.auth_time` where sign-in freshness matters. The client does not request
  `max_age`, and does not refresh tokens or call UserInfo. An App session otherwise continues
  whatever happens at the issuer: [revalidate it](#revalidate-sessions-and-receive-logout) to follow.

### Sign in an existing User

An App can bind a verified subject to one of its Users, then open its own session for that User
([ADR-0036](../../docs/kit/architecture/adr/0036-oidc-subject-bindings.md)). Pass
`oidcSignIn: true` to `createBetterAuth`; it adds a server-only call, no HTTP route.

```ts
import { openOidcSession } from '@kit/auth/oidc-sign-in'
import { findOidcUser } from '@kit/auth/repos/oidc-bindings'

async function applyAppPolicy(c, identity, returnTo) {
  const user = await findOidcUser(db, identity)
  if (user.status !== 'active' || !(await mayEnter(user.userId))) return c.redirect('/no-access')
  const headers = await openOidcSession(auth, c.req.raw, { ...identity, userId: user.userId })
  if (!headers) return c.redirect('/no-access')
  headers.set('location', returnTo)
  return new Response(null, { status: 302, headers })
}
```

- `findOidcUser` returns `active` or `disabled` with the `userId`, or `missing`. Profile changes at
  the issuer or in the App do not affect it.
- `openOidcSession` returns the headers that set the session cookie. It returns `null` when the
  subject is no longer bound to the admitted User or the User is inactive. The session follows the
  [credential generation](#session-credential-generation) like any other.

`bindOidcSubject(db, { issuer, subject, userId })` creates the binding. The App first proves that
the same person controls both the subject and the User: by an administrator's assignment, or by a
sign-in to the existing account during the same visit when its email is verified. A matching email is
not proof. Nor is a session of a User with an unverified email: anyone could have registered that
address, and the binding would remain after its owner proves it.

| Outcome      | Meaning                                                                               |
| ------------ | ------------------------------------------------------------------------------------- |
| `bound`      | The subject belongs to this User; repeating the call is safe                          |
| `conflict`   | The subject belongs to another User, or this User has another subject from the issuer |
| `ineligible` | The User is missing or disabled                                                       |

Subjects issued by Google itself (`https://accounts.google.com`) cannot be bound: the call throws
and names the `oidc_subject_google_uses_native_sign_in` constraint. To sign in with Google directly,
use [Google sign-in](#google-sign-in-opt-in). Another issuer is accepted even if the person signs in
there with Google.

Each App keeps its own Users, bindings, cookies and Organization memberships. A binding grants none
of them. Apps on one hostname also need a different `cookieName` each, or signing in to one replaces
the browser's session cookie for the other.

Other sign-in methods neither create nor remove a binding, and `unlink-account` does not count it as
a way to sign in. The Kit has no call to remove one; to end access, disable the User.

Once the set is applied, a trigger refuses a new Google link to a bound User while its email is
unverified, with the option on or off: an email match does not claim that User. Existing links,
passwords and password reset are not affected.

#### Adopt the bindings

1. Sync the `oidc_subjects` set with the sets the App already uses
   ([schema sync](../../docs/kit/kit-schema-sync.md)). It adds one empty table and a trigger on
   `account`, and changes no existing row. It refers to the canonical `user` table, so an App with
   its own cannot use it.
2. Apply the migration, then deploy with `oidcSignIn: true`. Without the table, lookups and bindings
   throw.
3. To move from the App's own identity table, pause its changes and call `bindOidcSubject` for each
   reviewed pair of subject and User. Resolve every `conflict` and `ineligible` by hand, then switch
   reads. Leave out pairs issued by Google; those people use native Google sign-in.

To roll back, deploy without the option and keep the set. Bindings no longer open sessions, but the
trigger remains, so an email match still cannot claim a bound User whose email is unverified. Other
sign-in methods work as before. Sessions already open last until they expire or are revoked. An App
returning to its own table first copies back the bindings made since the switch.

### Revalidate sessions and receive logout

An App can require that the issuer has recently confirmed a session, and close it when the issuer
reports a logout ([ADR-0037](../../docs/kit/architecture/adr/0037-federated-session-revalidation.md)).
This is optional: with `oidcSignIn: true`, sessions behave as described above. The App sets the
limits, decides which routes need them and owns every access decision.

1. Sync and apply the `oidc_sessions` set ([schema sync](../../docs/kit/kit-schema-sync.md)). It adds
   one empty table. Install `jose` next to `openid-client`.
2. Register the App at the issuer with a `backchannelLogoutUri`, so it receives notices. The Kit
   provider then also sends the session identifier (`sid`) in ID tokens, which tracking requires.
3. Pass `oidcSignIn: 'tracked'` to `createBetterAuth`. `openOidcSession` then records the issuer
   session from the verified identity, and throws if it has no `sid`.

Two Apps of the same issuer use the same code, each with its own origin, client, secret and database.
`client` and `applyAppPolicy` are those of the examples above:

```ts
import { createOidcLogoutReceiver } from '@kit/auth/oidc-logout-receiver'
import { checkOidcSession, endOidcSessions, settleOidcRevalidation } from '@kit/auth/oidc-session'

const MINUTE = 60_000
const ordinary = { freshForMs: 15 * MINUTE, absoluteLifetimeMs: 480 * MINUTE }
const privileged = { ...ordinary, freshForMs: MINUTE }

// After authentication, on every protected page.
async function requireFresh(c, session, limits) {
  const state = await checkOidcSession(db, session.id, limits)
  if (state.status === 'fresh') return
  if (state.status !== 'stale') return c.redirect('/sign-in')
  const check = await client.revalidate({ sessionId: session.id, returnTo: c.req.path })
  return check.status === 'redirect' ? check.response : c.text('Try again later', 503)
}

// In the policy of `client.complete`, before the sign-in outcomes.
async function afterRevalidation(c, result) {
  const outcome = await settleOidcRevalidation(auth, db, result)
  if (outcome === 'unavailable') return c.text('Try again later', 503)
  // The page reads the browser's current session, which another tab may have replaced.
  return c.redirect(result.returnTo)
}

app.get('/sign-in/callback', (c) =>
  client.complete(c.req.raw, (result) => {
    const { revalidation, returnTo } = result
    if (revalidation) return afterRevalidation(c, { ...result, revalidation })
    if (result.status === 'verified') return applyAppPolicy(c, result.identity, returnTo)
    const query = new URLSearchParams({ reason: result.status, returnTo })
    return c.redirect(`/sign-in?${query}`)
  }),
)

const receiver = createOidcLogoutReceiver({ issuer, clientId: env.OIDC_CLIENT_ID })
app.post('/oidc/logout', (c) =>
  receiver.receive(c.req.raw, (notice) => endOidcSessions(auth, db, notice)),
)
```

`oidc-session-worker.test.ts` runs two such Apps against the Kit provider: a logout in one browser, a
missed notice, an outage and a suspension.

#### Freshness

`checkOidcSession` reads the state of a session the App has already authenticated:

| Status      | Meaning                                                         | Usual answer           |
| ----------- | --------------------------------------------------------------- | ---------------------- |
| `fresh`     | The last successful validation is less than `freshForMs` old    | Continue               |
| `stale`     | It is not; the session is still open                            | Revalidate             |
| `expired`   | An absolute lifetime has passed                                 | New sign-in            |
| `untracked` | Another sign-in method, a session older than tracking, or ended | The App's own decision |

- Freshness starts at sign-in, then at the moment the App requested the last successful validation.
  An outage or a failed check does not move it: after a validation at 10:00 and an outage from 10:10,
  a 15-minute limit is reached at 10:15.
- No validation extends the absolute lifetime. It is separate from Better Auth's session expiry, which
  still applies.
- The Kit does not call `checkOidcSession` for the App. A route without it accepts the session until it
  ends, including Better Auth's own endpoints.
- For privileged work, use a shorter `freshForMs`. While the issuer is unavailable, refuse that work
  temporarily and keep the session.
- `revalidate` is a browser navigation. For an API request, answer with an error the page turns into a
  navigation to a route that calls it.

#### Limit sessions from the time of authentication

`absoluteLifetimeMs` counts from the sign-in to this App. An App opened on day 29 of a 30-day issuer
session would start another 30 days. To count from the moment the person authenticated at the issuer
instead, add `authenticationLifetimeMs`:

```ts
const auth = createBetterAuth({ ...options, oidcSignIn: 'tracked-auth-time' })

const DAY = 1440 * MINUTE
const limits = {
  freshForMs: 15 * MINUTE,
  absoluteLifetimeMs: 30 * DAY,
  authenticationLifetimeMs: 30 * DAY,
}

// In `requireFresh`, before the other outcomes.
const state = await checkOidcSession(db, session.id, limits)
if (state.status === 'expired' && state.reauthenticate) {
  return client.start(c.req.path, { reauthenticate: true })
}
```

`openOidcSession` records the verified `auth_time` claim with the tracked session. The stricter
lifetime applies: here the App opened on day 29 has one day left, and `freshUntil` never passes that
deadline. At the exact deadline the state is `expired`.

- A silent check renews freshness only. The recorded time never changes; a new sign-in records its own.
- `reauthenticate` is set when this lifetime is over. The issuer's session may still be open, and an
  ordinary `start` would return the same `auth_time` and loop. The Kit provider then accepts
  [password sign-in only](#openid-provider-opt-in). A person without a password signs out at the
  issuer, then uses the App's ordinary sign-in route, which calls `start` without the option. Keep that
  route reachable without an App session; the App decides how to present it.
- `openOidcSession` throws, and opens no session, when `auth_time` is missing, is not a positive whole
  number of seconds, is later than the token's `iat` or is more than 30 seconds ahead of the App's
  clock. The Kit provider always sends it. Other issuers may send it only when the client registration
  asks for it (`require_auth_time`).
- A session recorded without `auth_time` is `expired` under this limit, without `reauthenticate`: an
  ordinary sign-in is enough to record it.
- As with the other limits, a route that does not call `checkOidcSession` is not bounded.

This replaces an App's own table or column of authentication times or deadlines, the write beside
`openOidcSession` that fills it, and the comparison on each route. The App keeps the durations, the
choice of routes and its admission policy.

##### Adopt the authentication lifetime

1. Sync and apply the `oidc_session_auth_time` set with the sets already recorded, which must include
   `oidc_sessions` ([schema sync](../../docs/kit/kit-schema-sync.md)). It adds one nullable column.
   The `'tracked'` mode works with or without it.
2. Deploy a baseline release: `oidcSignIn: 'tracked-auth-time'`, and `authenticationLifetimeMs` in
   `checkOidcSession` on every route the limit covers, in place of the App's own check. Change nothing
   else in it. From then on, [roll back](#roll-back-the-authentication-lifetime) only to a version that
   enforces the limit.
3. If the App stored the verified `auth_time` of its open sessions, copy it just before that
   deployment, in seconds, and once more after it. Adapt the names of the App's table:

   ```sql
   UPDATE oidc_session SET auth_time = (
     SELECT a.auth_time FROM app_sign_in a WHERE a.session_id = oidc_session.session_id
   ) WHERE auth_time IS NULL;
   ```

   If it stored a deadline computed from `auth_time`, subtract the lifetime it used. Never copy a
   local sign-in time or `iat`: leave the value null, and the person signs in again. The column
   refuses a value in milliseconds.

4. Remove the App's own write and storage in a later release.

##### Roll back the authentication lifetime

The check holds the limit, not a cleanup. Every version that serves requests must therefore enforce
it, including the one you return to and while two versions overlap:

| Version to return to                                                   | Allowed                                                  |
| ---------------------------------------------------------------------- | -------------------------------------------------------- |
| The baseline release or a later one                                    | Yes, if no covered route gets a longer lifetime than now |
| An earlier one whose own check meets the three conditions below        | Yes, on the same condition; some people sign in again    |
| Any other, such as `'tracked'` without the limit or `oidcSignIn: true` | No                                                       |

Each version applies its own duration to the recorded time. If you shortened
`authenticationLifetimeMs` since the version you return to, set the shorter value in it first;
otherwise a session already `expired` becomes valid again.

An earlier version's own check is safe only if it:

- finds its record by App session ID, not by User;
- counts from the verified `auth_time`, not from a local time;
- refuses a session that has no record, which is how it sees one opened by the newer version.

If its storage was removed, recreate it empty before returning to that version. In the other direction,
the Kit check finds no `auth_time` on a session the earlier version opened, and answers `expired`.

Deleting sessions does not make another version safe: one opened during or after the deletion would
run to its local limit. Without an allowed version, fix forward. If that cannot wait, stop both the
sign-ins and the protected routes until a version that enforces the limit serves every request.

#### Revalidation outcomes

`revalidate` asks the issuer with `prompt=none`, so the person sees no page. It returns a `redirect`, or
`unavailable` when the issuer cannot be reached. `settleOidcRevalidation` applies the answer to the
session that asked, and to no other:

| Outcome       | Meaning                                                                        | App session |
| ------------- | ------------------------------------------------------------------------------ | ----------- |
| `confirmed`   | Same issuer, subject and `sid`                                                 | Fresh again |
| `ended`       | The issuer reported `login_required`, or named another person or session       | Closed      |
| `unavailable` | Any other result, such as an outage, an invalid response or `consent_required` | Not changed |

After `unavailable`, show an error rather than redirecting back: the page would ask again and loop. If it
persists with a `code` such as `consent_required`, offer an ordinary sign-in. A new sign-in at the issuer
has another `sid`: the App opens a new session for it and never revives the old one.

#### Logout notices

`receive` validates the standard back-channel logout token against the issuer's current keys, then calls
the App. It answers 200 once the App has applied the notice, 400 for an invalid request, and 503 if the
keys cannot be read. If the App throws, the error propagates.

| `notice.scope` | Token claims | Sessions `endOidcSessions` closes                  |
| -------------- | ------------ | -------------------------------------------------- |
| `session`      | `sid`        | Those opened from that issuer session: one browser |
| `account`      | `sub` only   | All those of the subject whose sign-in is earlier  |

- Repeated notices close nothing more. A late one never closes a session from a later sign-in. When an
  `account` notice and a sign-in carry the same second, their order is unknown: the session becomes
  `stale`, and the issuer decides at the next revalidation.
- The Kit provider always sends `sid`. When it ends all sessions of a User, Apps receive one `session`
  notice for each; other issuers may send one `account` notice.
- Notices can be lost, and the Kit provider does not retry them. Never rely on them alone: `freshForMs`
  bounds how long a missed one goes unnoticed. That bound also covers a notice that arrives while a
  sign-in is being completed.
- A logout is not a suspension, whatever its scope. `endOidcSessions` closes sessions only; API keys,
  hosted grants, memberships and the User stay as they are. To suspend the person in this App, follow
  [account state](#account-state): `disableAccount` also retires their grants, and enabling them again
  restores neither old sessions nor old grants.
- The route is public and authenticated by the token alone. Exempt it from session, origin and CSRF
  checks, and limit its request rate and body size: each request reads the issuer's metadata and keys.
- If the App is also an OpenID provider, closing a session notifies its own relying parties, within the
  limits of `endOidcUserSessions`.

Sessions opened before tracking are `untracked`. An App that requires tracking sends them to sign in. To
roll back, stop calling these functions and return to `oidcSignIn: true`; the table can stay. An App that
limits sessions from the time of authentication follows
[its own rollback](#roll-back-the-authentication-lifetime) instead.

## Google sign-in (opt-in)

Pass `google: { clientId, clientSecret, allowedDomains }` or
`google: { clientId, clientSecret, anyAuthoritativeAccount: true }` to
`createBetterAuth`. Exactly one mode is required. Use a Google OAuth **Web
application** client and register `<auth-origin>/api/auth/callback/google` as
its redirect URI, where `<auth-origin>` is the scheme and host of
`BETTER_AUTH_URL`. Do not append `/api/auth` twice if `BETTER_AUTH_URL` already
includes it. The App supplies client credentials from secret storage.

An exact Google redirect start (`POST /api/auth/sign-in/social` with
classifiable Google JSON and no `idToken`) and the exact callback
(`GET /api/auth/callback/google`) have separate budgets of 40 requests
per address per 15-minute window. A start whose body exceeds 64 KiB
still spends the ordinary address budget, as before. Requests carrying
a session still spend the usual session budget. See the
[auth abuse runbook](../../docs/kit/auth-abuse-response.md#better-auth-deny-by-default).

In `allowedDomains` mode, supply a non-empty list of DNS domains, normalized to
lowercase and matched exactly. The verified Google ID token must have
`email_verified: true` and an `hd` matching both the email domain and the
allowlist. In `anyAuthoritativeAccount` mode, the verified token must have
`email_verified: true` and either a `gmail.com` email or a non-empty `hd` claim,
following [Google's guidance on when Google is authoritative](https://developers.google.com/identity/sign-in/web/backend-auth).
Third-party email addresses without `hd` are refused. Invalid configuration
throws at construction; omit `google` to leave the provider unconfigured.

By default, only existing Users can sign in. First-time linking matches the primary only.
An unverified User who has never signed in (no linked Account and no session) may link on first
sign-in only when public sign-up is disabled; Google then verifies the local
email. Otherwise the local email must already be verified. Linking is email-based,
under the same ownership model as magic link. Inactive accounts cannot open a
session. Provider tokens are discarded before account persistence and are not
logged.

With public sign-up disabled, the Kit assumes the App created every User for the
person who controls its address. A User with `emailVerified: false` and no
account or session can therefore be claimed on first Google sign-in by the Google
owner of that address: `emailVerified: false` does not keep a User from signing
in. Mark a User that must not sign in yet as disabled. Google linking does not
invalidate a still-valid password-setting token, including one sent in a welcome
invitation. Send these tokens only to the User's address, never through a screen
or channel an inviter or administrator can read.

The App owns the sign-in button and must pass its login page as Better Auth's
`errorCallbackURL` when starting sign-in. Also configure the top-level
`createBetterAuth` option `googleErrorURL?: string` with an absolute `https:` or
`http:` URL on a trusted origin for the App login page. This fallback is used when OAuth state is
missing or already consumed and when account lookup fails; it defaults to
`/login` on the first trusted origin. It does not replace `errorCallbackURL`
for normal initial sign-in.

The redirect flow supplies `error` codes: `unable_to_get_user_info` (invalid
token or identity policy), `signup_disabled` (a new User was not admitted),
`account_inactive` (disabled or unreadable account), `account_not_linked`
(implicit linking refused), and `google_email_mismatch` (the Google email no
longer matches the linked User). With [login addresses](#login-addresses-opt-in-schema-set)
enabled, a verified secondary of that User still matches an existing link.
Better Auth may also return protocol errors such as
`invalid_code` or `state_not_found`. Direct Google ID-token sign-in and manual
account linking are unsupported; direct routes return HTTP 400 with
`GOOGLE_REDIRECT_ONLY`.

This option supplies no login UI, deployment secrets, or product domain list.

### Admit a new Google User

Set `google.admit` to a `GoogleAdmissionHook` (from `@kit/auth/factory`) in either
Google mode. For example, an App can check its own invitation records:

```ts
google: {
  clientId,
  clientSecret,
  anyAuthoritativeAccount: true,
  admit: ({ claims }) => hasActiveInvitation(claims.email.toLowerCase()),
}
```

The hook runs after Better Auth verifies the ID token and the Kit checks the
Google mode, and only when the callback finds neither a linked Google Account
nor a User with the same email. With login addresses enabled, a secondary or a
primary held under another spelling never reaches `admit`. The hook receives
`{ claims, request }`: the verified
`sub`, `email`, `email_verified: true`, optional `hd`, and the HTTP callback
`Request`. No provider token is passed to the hook. Treat request headers and
parameters as untrusted; do not log the request or claims.

Return `true` (or a promise for it) to admit. Any other result or a throw returns
`signup_disabled` without writing a User, Account, or session. The Kit does not
expose the hook error. An admitted callback creates the User and Google Account
together, then Better Auth issues the session. A competing callback can lose the
database race and need a fresh sign-in.

The hook is a read-only decision. It can run more than once for the same
Google identity, including concurrently; it must not consume invitations,
provision roles, or write product state. No product transaction is shared with
auth. Accept invitations and grant access after sign-in under the App's normal
authorized flow. This hook does not change `allowPublicSignup` or how existing
Users, including pre-created unverified invitees, link their Accounts.

## Login addresses (opt-in schema set)

A User can verify several addresses, sign in through any of them and choose the primary that
receives password resets. The User id and Organization access stay the same. The App supplies
the settings and confirmation pages. See [ADR-0031](../../docs/kit/architecture/adr/0031-verified-login-addresses.md).

[Adopt the set](#adopt-the-set) before enabling `loginAddresses: { enabled: true }` on
`createBetterAuth` from `@kit/auth/factory`. This one option enables proof, sign-in, recovery
and promotion together. It requires both `emailPort` and `emailConfig` at construction. Omit
it for ordinary single-address behavior, even if the schema is present. `LoginAddressesOption`
and `AddressProofRenderer` are available as types from the same entry point.

The opt-in `login_addresses` schema set holds one row per held address: each User's primary,
kept in step with `user.email` by database triggers, and verified secondaries.
The normalized address is the key, so no writer can give a second User an
address that another User holds as primary or secondary. That covers sign-up, Google User
creation, App provisioning, seeds and Workers still on the previous Kit version.

- Such a write fails like a duplicate `user.email`. `isUniqueConstraintError` from `@kit/db`
  matches it, sign-up returns its usual refusal and Google sign-in redirects with
  `unable_to_create_user`.
- An ignored or refused claim leaves the holder and its addresses intact, including when
  an upsert skips the proposed User. Exact duplicates can still be skipped by `OR IGNORE` or
  `DO NOTHING`, or update the holder's own row in an upsert. This is a per-claim guarantee:
  `OR FAIL` can keep earlier successful rows in a multi-row statement.
- Use promotion to change the primary. Writing `user.email` directly releases the former
  primary and does not coordinate with recovery. Deleting a User releases all its addresses.
- Apps never write `login_address`, `login_address_guard` or `login_address_request`. The
  `login_address_requests` module stores pending requests, which never hold an address.

Supported addresses are printable ASCII (U+0020 to U+007E) once surrounding whitespace is
trimmed; the check runs before lower-casing and never transliterates. Writing any other address
fails with `login_address: address outside printable ASCII`.

### Server checks

Import them from `@kit/auth/repos/login-addresses`. Each takes the App's Drizzle D1 database
first:

| Function                                | Returns                                                          |
| --------------------------------------- | ---------------------------------------------------------------- |
| `findLoginAddressHolder(db, address)`   | `{ userId, kind, verified }` of the holder, or `null`            |
| `userLoginAddress(db, userId, address)` | `{ kind, verified }` when that User holds the address, or `null` |
| `listUserLoginAddresses(db, userId)`    | `{ primary: { address, verified }, secondaries: [{ address }] }` |

- `kind` is `'primary'` or `'secondary'`. A secondary is always verified. A primary carries
  `user.emailVerified`, so `verified: false` means reserved, not verified control.
- Addresses are normalized first; an address outside the supported set returns `null`.
- `listUserLoginAddresses` returns `null` for an unknown User. Pass it the signed-in User's own
  id: none of these functions authorizes its caller, and none is a route or grants authority.
- Each throws when the store cannot be read, including before the set is applied. Never treat a
  failure as a free address. The error, `login address store unavailable`, names no address.

### Holder operations

With the option enabled, these routes are relative to the Better Auth `/api/auth` mount:

| Operation | Route                           | Session           | Body                     | Success (200)                                                                                                   |
| --------- | ------------------------------- | ----------------- | ------------------------ | --------------------------------------------------------------------------------------------------------------- |
| List      | `GET /login-addresses`          | Holder            | —                        | `{ primary: { address, verified }, secondaries: [{ address }], pending: { address, kind, expiresAt } \| null }` |
| Request   | `POST /login-addresses/request` | Fresh holder      | `{ email, callbackURL }` | `{ pending: { address, kind, expiresAt } }`                                                                     |
| Prove     | `POST /login-addresses/prove`   | Requesting holder | `{ token }`              | `{ address, kind, verified: true }`                                                                             |
| Promote   | `POST /login-addresses/promote` | Fresh holder      | `{ email }`              | `{ address, kind: 'primary', verified: true }`                                                                  |

`kind` is `primary` or `secondary`. `pending` is the holder's own live request: unexpired and
within the holder's own scope. A primary request is in scope while its address is the unverified
primary; a secondary request while the primary is verified and the holder does not hold the
address. List never reflects another User: a pending secondary can still end in
`ADDRESS_UNAVAILABLE` at proof, and stays listed until it expires or is replaced. List reads the
addresses and the request in one batch, so a concurrent proof shows an address either as pending
or as verified. Only a holder's own browser session is accepted: an `Authorization` header is
refused, as are Impersonation and Organization representation. The existing session guard also
refuses disabled Users and stale credential generations. API keys, hosted MCP tokens and
delegation cannot manage addresses.

Request and promote take a new login address in one syntax. Surrounding whitespace is trimmed,
then two checks run before lower-casing: the Kit's mail syntax, and the e-mail check of the
Better Auth routes the option signs in through (password sign-in, magic link and reset). The mail
syntax is a dot-atom local part of at most 64 characters with single dots, then `@` and a host of
two or more letter, digit and hyphen labels, at most 254 characters in all; quoted local parts
and address literals are refused. With the pinned Better Auth, the local part then uses only
letters, digits, `_`, `'`, `+` and `-` and does not end with `'`, and the last host label has
two or more letters only. Any other address returns `ADDRESS_INVALID` with no mail, request or
change, so every address a holder adds or promotes also signs in and gets magic links, and
requests resets while it is the primary.

An adopted primary keeps the D3 supported set instead: it stays held by its User even outside
this syntax, and Better Auth's route checks apply to it as without the option. It cannot be
proven or promoted; once demoted, it stays a held secondary.

Request stores and sends the address lower-cased. While the primary is unverified, only a proof
of that primary is accepted; once verified, a request adds a secondary. The response does not
reveal whether another User holds the requested address.
The request is recorded only after its mail is sent, and only if it is still in scope. A refused
or failed send records nothing and keeps any earlier request. An address the holder verified
during the send, by an earlier proof or a magic link, records nothing and answers
`ADDRESS_ALREADY_HELD`. A User has at most one pending request, and a recorded request replaces
the earlier one. Expired requests remain stored until replaced or the User is deleted.
Holder operations require both modules of the `login_addresses` set. On an incomplete set,
promotion returns a generic 500 and changes nothing. Check migration order before retrying.

`callbackURL` identifies the App confirmation page, relative or absolute on a trusted origin.
The Kit appends `token` and checks the resulting link against the token-link origin policy. The
App must show the receiving account's primary on that page before the holder explicitly POSTs
the token: following the mail link with GET never consumes it. Tokens are valid for one hour,
stored only as a digest and single-use.

Proving a secondary succeeds only if no User holds it and the primary is still verified. Proving
a primary succeeds only while it is still the User's unverified primary; once another flow has
verified it, the proof is invalid. A request is consumed only with the write it causes, and the
two commit together; there is no transfer or merge. Proof grants no session, sign-in,
membership, invitation acceptance or primary change. Primary proof preserves Accounts, sessions
and credential generation.

Promote accepts only the holder's verified secondary, in that syntax. The former primary becomes
a verified secondary in the same operation. Failed changes leave both addresses intact. A fresh
session is required for request and promote; sign in again on `SESSION_NOT_FRESH`. Promotion
preserves Accounts, sessions, credential generation, memberships and Roles. The session and
OpenID `email` claim reflect the new primary; key the User by id or `sub`, not email.

| HTTP | Code                        | Refusal                                                  |
| ---- | --------------------------- | -------------------------------------------------------- |
| 400  | `ADDRESS_INVALID`           | Address outside the login address syntax                 |
| 400  | `ADDRESS_PROOF_INVALID`     | Expired, consumed, superseded or mismatched proof        |
| 401  | `UNAUTHORIZED`              | Missing session or an `Authorization` header             |
| 403  | `HOLDER_SESSION_REQUIRED`   | Impersonation or Organization representation             |
| 403  | `SESSION_NOT_FRESH`         | Request and promote require a fresh session              |
| 403  | `PRIMARY_NOT_VERIFIED`      | Verify the primary before adding or promoting an address |
| 403  | `INVALID_CALLBACK_URL`      | Callback or token link fails origin policy               |
| 409  | `ADDRESS_ALREADY_HELD`      | Holder already holds the requested verified address      |
| 409  | `ADDRESS_UNAVAILABLE`       | Another User holds the address at completion             |
| 409  | `ADDRESS_NOT_SECONDARY`     | Not a verified secondary of this holder                  |
| 409  | `RECOVERY_IN_PROGRESS`      | Reset handoff in progress; retry after delivery          |
| 424  | `ADDRESS_PROOF_SEND_FAILED` | Proof mail was refused or failed; nothing is recorded    |
| 429  | `RATE_LIMITED`              | A budget is full; `Retry-After` gives the wait           |

A failed send answers 424, not a 5xx: the Kit mount replaces every 5xx body with its internal
error, which would hide the code.

`EmailPort.send` receives `purpose: 'address-proof'` for proof mail and `purpose: 'recovery'`
for a reset to a verified primary. Ordinary sends carry no purpose. A purpose describes the
mail; it does not authorize delivery. The App may apply a distinct recipient policy for these
purposes, never in place of transport restrictions. Recipient allowlists, the From pin, staging
prefix and required staging allowlist, token-link origins and log redaction still apply.

`@kit/email` provides `buildAddressProofEmailText` in English and French. The dedicated
`loginAddresses.renderProof` renderer takes `{ kind: 'address-proof', to, url, locale, productName,
expiresInSec }`; `emailConfig.render` continues to receive only `magic-link` and
`reset-password`. Recipient locale comes from `emailConfig.resolveRecipientLocale(address)`.
Without `loginAddresses.renderProof`, the default proof template also uses
`emailConfig.presentation`. Each custom renderer takes precedence over the default
template for its own messages and receives the same inputs regardless of presentation.

All four routes spend the address and session front buckets (20 per 15 minutes each). After
validation, before recording or sending, request spends the per-holder proof budget (5 per 15
minutes across addresses and sessions), then the e-mail bucket of the normalized requested
address, shared with sign-in mail to it (20 per 15 minutes). Neither is repaid, even when the
send fails. See the [auth abuse runbook](../../docs/kit/auth-abuse-response.md).

### Adopt the set

1. **Check the Deployment's D1, read-only.** `loginAddressAdoptionCountsSql` returns one row:
   `colliding_addresses`, `colliding_users` and `unsupported_users`, without any address or User
   id. `loginAddressAdoptionUserIdsSql` lists the User ids of each collision and unsupported
   primary, never addresses, for whoever resolves them. Both read `user` only.
   `countLoginAddressAdoptionConflicts(db)` and `findLoginAddressAdoptionConflicts(db)` run them
   from code. With Wrangler, from the App directory:

   ```bash
   SQL="$(bun -e "import { loginAddressAdoptionCountsSql as q } from '@kit/auth/repos/login-addresses'; process.stdout.write(q)")"
   bunx wrangler d1 execute <database> --remote --env <environment> --command "$SQL"
   ```

   Any non-zero count stops adoption. The Kit neither merges Users, picks a winner nor edits an
   address: resolve each case through the App's own process, then check again.

2. **Sync and apply.** Add the set with `--modules core,audit,login_addresses` plus every set the
   manifest records ([schema sync](../../docs/kit/kit-schema-sync.md)), then apply migrations.
   Adoption appends 0036 then 0037; a Deployment that already applied 0036 syncs and applies
   0037 before deploying code that reads the request table. The 0036 migration runs the same
   check first. If a conflict remains, it fails with
   `CHECK constraint failed: colliding_users = 0` or `... unsupported_users = 0` and Wrangler
   rolls the whole file back. Otherwise it reserves every primary for its User. It keeps every
   `emailVerified` value, adds no secondary and leaves Users, Accounts, memberships and sessions
   unchanged.
3. **Deploy with the option off** to every Worker sharing the auth D1. The server checks
   require the set even when sign-in does not.
4. **Verify routing.** Confirm that each Worker serves the new version before enabling any
   mount. Otherwise a secondary may sign in on one Worker and fail on another.
5. **Enable together.** Pass `loginAddresses: { enabled: true }` with `emailPort` and
   `emailConfig` on every `createBetterAuth` mount, then expose the App UI. For an unverified
   primary, offer primary proof first. Unlike magic-link verification of an unverified User,
   it preserves existing credentials, provider links and sessions.

To turn the feature off, remove the option on all mounts. Holder operations, secondary
sign-in and purpose tags stop. Holders can use their primary. An existing Google link whose
email is now a secondary gets `google_email_mismatch` until the option returns. Addresses
remain reserved and the database still enforces uniqueness.

The Example App carries the set in its migration journal and follows this order. Its
provisioning treats any holder of the normalized address as taken. An invitation to a held
address outside the Organization creates a pending invitation without provisioning another
User or revealing the reservation. Acceptance requires a session and a matching current
primary. When only normalization matches, that primary must be verified. A secondary alone
cannot accept.

A Deployment that never adopts the set syncs nothing new and behaves as before. With the set, a
single-address App signs up, signs in and refuses taken addresses as before. A previous Kit
version runs against an adopted database, still bound by the triggers; its Example App looks
Users up by the stored spelling again, so provisioning or inviting another spelling of a held
primary fails until the current version returns. Removing the set from the manifest leaves its
tables and triggers applied.

### Sign-in and recovery through a verified address

With `loginAddresses: { enabled: true }`:

| Flow             | Through the primary  | Through a verified secondary              |
| ---------------- | -------------------- | ----------------------------------------- |
| Password sign-in | as before            | the same User, with its password          |
| Magic link       | link to that address | link to the secondary, the same User      |
| Password reset   | mail to the primary  | no mail, answered as an unknown address   |
| Password sign-up | refused as taken     | refused as taken                          |
| Google, linked   | as before            | same User if the verified address matches |
| Google, unlinked | as before            | `account_not_linked`, no new User         |

- Google still checks the configured domains and verified identity. An existing Google link
  survives promotion because its former primary stays verified. The primary matches a link as
  before, by its stored spelling ignoring case: normalization adds no match, so an adopted
  primary stored with surrounding whitespace still gets `google_email_mismatch`. A secondary
  never qualifies for first-time linking, sign-up or a call to `google.admit`. If an adopted
  primary is held under a spelling that the usual lookup misses, Google does not create or link
  a second account by normalization. The callback returns `account_not_linked`.
- For password and magic-link flows the stored primary is looked up first. A miss reads the
  set, which resolves it to its holder: a verified secondary, or a primary stored in another
  spelling, such as an adopted mixed-case one. A pending request resolves nothing and never hides
  the User holding the address.
- **Password reset.** Only the current primary, in any of those spellings, gets reset mail. A
  verified secondary, including the former primary after a promotion, gets none, and the response
  is the generic reset answer. Tell Users in the App to enter their primary address, or to sign in
  with a magic link to a secondary.
- The account rules apply whatever the address: a disabled User cannot sign in,
  `DISABLE_PASSWORD_AUTH` and the sign-up setting cover every address, and a magic link to a held
  address signs its holder in without creating a User. Signing in never changes the primary.
- An unreadable set refuses the request, with no User created, instead of treating the address
  as unknown. A primary still signs in without reading it; its reset is not sent.
- **Current primary.** Before the port gets a reset, the Kit reserves the User in one conditional
  write that succeeds only while the recipient is still its primary, and keeps the reservation
  until the port returns. After a primary change committed during the request, nothing is sent,
  to either address; a new request must name the new primary. The reservation also needs the reset
  token stored for that User to be unexpired, and a handoff after that stored expiry sends nothing.
- **During recovery.** Promotion returns `RECOVERY_IN_PROGRESS` while the port holds a reset
  for this User. Retry after the send finishes. If a Worker stops during the send, the
  reservation expires one reset token lifetime after the token's stored expiry. A reset
  handed off before promotion stays valid until it expires. Delivery can happen later.
- **Recovery mail.** If the port refuses the primary, the Kit never falls back to another
  address of the User. A reset to an unverified primary carries no purpose.
- **Budget.** A reset spends only the e-mail budget of the address named, as before.

Promotion does not remove a sign-in method. Anyone who controls a verified mailbox can still
use its magic links. There is no address removal or transfer operation.

## Passkeys (opt-in)

An existing User can enroll passkeys and sign in with them to an ordinary Kit session.
`@better-auth/passkey` owns WebAuthn; the App owns the screens, the recovery policy and business
access. See [ADR-0038](../../docs/kit/architecture/adr/0038-optional-passkeys.md).

1. **Sync and apply.** Add the set with `--modules core,audit,passkeys` plus every set the manifest
   records ([schema sync](../../docs/kit/kit-schema-sync.md)), then apply migrations. The migration
   creates one empty table and changes no existing row.
2. **Install the peer** at the Better Auth version of this package:
   `@better-auth/passkey@1.7.30`. Another version is refused on the first use of the handle.
3. **Enable the option** on every mount that serves the ceremonies:

   ```ts
   import { createBetterAuth } from '@kit/auth/factory'
   import { createPasskeys } from '@kit/auth/passkeys'

   createBetterAuth({
     // …existing options
     passkeys: createPasskeys({ rpName: 'Example', origin: 'https://app.example.com' }),
   })
   ```

4. **Add the client** on the pages at `origin`, then the screens. `baseURL` is the API origin; without
   it the client calls the pages' own origin:

   ```ts
   import { passkeyClient } from '@better-auth/passkey/client'
   import { createAuthClient } from 'better-auth/client'

   export const authClient = createAuthClient({
     baseURL: 'https://api.example.com',
     plugins: [passkeyClient()],
   })
   ```

   When the API has its own origin, it must allow credentialed CORS from `origin` and stay on the same
   registrable domain, or the browser sends no cookie
   ([hosts, cookies and CORS](../../docs/kit/environments.md#3-hosts-cookies-cors)).

`origin` is the exact origin of the pages that run the ceremonies, not of the API, and must be in
`trustedOrigins`; the factory call throws otherwise. Its host is the relying party ID, so
changing the host later makes enrolled passkeys unusable. The ceremonies refuse an assertion from
any other origin, and enrollment, listing, renaming and removal answer `PASSKEY_ORIGIN_REFUSED` to
its pages. A browser sends no `Origin` on a same-origin GET, so the `Referer` then names the page: if
the pages and the API share an origin, a `no-referrer` policy on those pages makes listing and the
start of enrollment answer 403. An App with several web origins enables passkeys on one of them per mount.

Passkeys belong to the User, not to one App: mounts that share a database share them. The holder
manages the same list from each, and since a relying party has no port, mounts on one host with
different ports accept the same passkeys. Use separate databases to separate them.

The routes are relative to the Better Auth `/api/auth` mount:

| Operation | Route                                                                                    | Requires                                     |
| --------- | ---------------------------------------------------------------------------------------- | -------------------------------------------- |
| Enroll    | `GET /passkey/generate-register-options`, then `POST /passkey/verify-registration`       | The holder's fresh session, a verified email |
| Sign in   | `GET /passkey/generate-authenticate-options`, then `POST /passkey/verify-authentication` | A passkey of an active User                  |
| List      | `GET /passkey/list-user-passkeys`                                                        | The holder's session                         |
| Rename    | `POST /passkey/update-passkey`                                                           | The holder's session                         |
| Remove    | `POST /passkey/delete-passkey`                                                           | The holder's session                         |

- Both ceremonies require user verification. The session still states no assurance level: do not
  treat it as multi-factor sign-in, and keep authorizing as for any other session.
- The database refuses a passkey for a disabled User or an unverified email, even if that changes
  while the enrollment is being verified.
- A session is fresh for one day after sign-in. On `SESSION_NOT_FRESH`, ask the User to sign in again.
- `EMAIL_NOT_VERIFIED` refuses enrollment until the User has proved their address. A first proof
  removes earlier sign-in methods but would leave a passkey behind.
- `ENROLLMENT_SESSION_REFUSED` answers `createSession: true`: enrollment never opens a session.
- `HOLDER_SESSION_REQUIRED` refuses a session under Impersonation or Organization representation.
- A removed passkey no longer signs in, including a sign-in still being verified. Sessions already
  open, other passkeys and other sign-in methods stay.
- **Recovery.** A password reset ends sessions but keeps passkeys, and so does disabling a User. If
  the App's recovery must exclude earlier credentials, delete the User's rows of
  `passkeysDrizzleSchema.passkey` from `@kit/auth/schema`, under the App's own authorization.

To turn passkeys off, remove the option; the routes go and the rows stay. An App that never enables
the option installs and syncs nothing.

## Development

- Where to add: `src/org-roles.ts` for access roles; `src/react/` for forms; `src/repos/` for persistence.
- Test: `bun run --filter @kit/auth test`
- Typecheck: `bun run --filter @kit/auth typecheck`
