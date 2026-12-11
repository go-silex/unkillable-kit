# @kit/auth

Authentication primitives and integration surfaces; it does not own product-specific identity policy.

## Entry points

- `@kit/auth`: environment, sessions, keys and organization access helpers.
- `@kit/auth/schema`: authentication database tables.
- `@kit/auth/factory`: Worker authentication factory and email integration.
- `@kit/auth/oidc-provider`: optional OpenID provider composition and administration helpers.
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

Omit `render` to keep the Kit's default templates unchanged. App-sent e-mails
such as invitations and welcome e-mails do not use this hook.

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

The Kit has no maintenance switch. The edge barrier is a Cloudflare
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

The pinned Better Auth 1.7.28 uses `redirect: 'manual'` for back-channel
logout delivery on Workers. Delivery remains best effort; see the limitations
below.

When OIDC is enabled, the provider requires `better-auth`, `@better-auth/core`, and
`@better-auth/oauth-provider` at exactly `1.7.28`; an instance checks this when it initialises its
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
1.7.28; the relying party should treat that token as revoked.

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
That read is not atomic with code persistence. Magic link, social sign-in and
sign-up do not qualify. Existing sessions are not backfilled. Requests without
a freshness constraint do not require password evidence.
Keep clocks synchronized across all hosts serving the issuer. Clock skew can
make a continuation look expired or make password evidence look future-dated;
the provider denies in either case.

Offer password sign-in and use the Better Auth provider client plugin to pass the
signed `oauth_query` unchanged. Magic-link send and social sign-in return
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

By default, only existing users can sign in. Accounts link by the same email. An unverified
user who has never signed in (no linked account and no session) may link on first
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
(implicit linking refused), and `google_email_mismatch` (a linked identity's
email changed). Better Auth may also return protocol errors such as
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
nor a User with the same email. It receives `{ claims, request }`: the verified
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

## Development

- Where to add: `src/org-roles.ts` for access roles; `src/react/` for forms; `src/repos/` for persistence.
- Test: `bun run --filter @kit/auth test`
- Typecheck: `bun run --filter @kit/auth typecheck`
