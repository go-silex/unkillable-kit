# @kit/auth

Authentication primitives. It does not own product identity policy.

## Entry points

- `@kit/auth` sessions, keys and organization access; `@kit/auth/schema` tables; `@kit/auth/factory` per-request Worker factory.
- `@kit/auth/oidc-provider`: optional first-party OpenID provider. Not the hosted MCP shell; an OIDC identity grants no MCP authority.
- `@kit/auth/hono` guards; `@kit/auth/snapshot` (`attestRequestSession` reads credential generation in the live-session statement); `@kit/auth/hosted-dispatch` for the hosted MCP shell.
- `@kit/auth/testing`: `createTestSessionCookie` for Node tests only (`NODE_ENV=test`). It skips sign-in; keep real sign-in in `CP-AUTH-*`. `memory-d1` is not exported.

Mount per the [mount contract](../../docs/kit/product-consumer-contract.md#better-auth-mount). Access: [ADR-0003](../../docs/kit/architecture/adr/0003-multi-tenant-rbac-modules.md).

## Factory

Call `createBetterAuth` per request; never cache the handle. It checks configuration at construction and builds Better Auth on first use. Pin `better-auth` and `@better-auth/core` to the same exact version. It emits fixed library events, not raw errors (those can hold bound credentials).

`DISABLE_PASSWORD_AUTH = "true"` (quoted string, or `disablePasswordAuth: true`) 404s email/password routes. It does not delete password rows or close Google, magic-link or existing sessions.

Redirect targets must stay on trusted origins, as a browser would resolve them, or the answer is HTTP 403 `INVALID_CALLBACK_URL`. A relative `Location` that leaves the request origin is HTTP 403 `INVALID_REDIRECT_URL` and is not sent. `auth.api` checks relative targets only.

OIDC also requires `@better-auth/oauth-provider` at exactly `1.7.30`. Private JWKs are encrypted with the Better Auth secret, not by the migration. Access-token rows cascade on session delete. `prompt=login` / `max_age` age a password sign-in from session `createdAt`; the relying party checks `auth_time` (`acr` `"0"`, no `amr`).

## API key scopes

`read`, `write` and `admin` are independent. Store them with `encodeApiKeyScopes` (`surface:rest` / `surface:mcp` in the same column). No surface entries means REST only; missing `rest` is 403 on REST. Malformed strings grant nothing. Surfaces cannot change after issuance.

Without a synchronous `keyScope` allowlist, every API key is denied. That hook never replaces Organization or Role checks. Register real middleware via `authorization.middleware` before any Kit guard; other `ALL` registrations are terminal. `view(c).identity.keyId` is the row id, never the secret.

## Account state

`disableAccount` / `enableAccount` are Deployment-wide. Disabling revokes sessions; enabling does not restore them. With OIDC on, await `endOidcUserSessions` before any direct session delete, including `disableAccount`. Apply the account-state migration before deploy.

## Session credential generation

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

### Cut over to v0.26.0

Prepare the [Kit `core` schema sync](../../docs/kit/product-consumer-contract.md#schema-composition) and identify every Worker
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
   [version check](../../docs/kit/deploy-cloudflare.md#deploy-verify) can confirm the build; a single response does
   not prove that a gradual rollout is complete. If any Worker has not switched, stay paused.
5. **Retire hosted MCP grants**, if used, for all Users in that Deployment while still paused.
   Follow [Retire hosted grants](../mcp/README.md#retire-hosted-grants).
6. **Reopen** using the last step of the [edge barrier procedure](#pause-and-drain-the-fleet).
   Users sign in again, then affected MCP clients authorize again.

### Pause and drain the fleet

The [starter's maintenance page](../../apps/starter-api/README.md#optional-maintenance-mode) does not replace this procedure.
The edge barrier is a Cloudflare
[zone WAF custom rule](https://developers.cloudflare.com/waf/custom-rules/) with action **Block**
in each affected zone. It stops public traffic to the fleet, including session issuance and use,
OAuth and identity-ticket traffic, except for the checks below.

During cutover or rollback, if a Worker secret changes, repeat the
[routing check](../../docs/kit/deploy-cloudflare.md#routing-after-a-worker-secret-change)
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
   `GET` routes for `/health` and the uncached [version check](../../docs/kit/deploy-cloudflare.md#deploy-verify),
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

### Roll back to v0.25.0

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

### End sessions during maintenance

With the OpenID provider enabled, use a trusted server-side operation in the API App that runs
the provider against the affected database and is compatible with its schema. Enumerate the
distinct `user_id` values in `session` and await `endOidcUserSessions(auth, userId)` from
`@kit/auth/oidc-provider` for each before any direct session deletion. The helper deletes those
sessions and runs the provider's logout hooks. If a call fails, stay paused
and resolve the failure rather than substituting a raw delete. Review the
[provider's logout limits](#factory): notifications are best effort and bounded;
the helper does not confirm delivery or complete refresh-token revocation.

Without the OpenID provider, run `DELETE FROM session` on the remote Better Auth D1 from the
API App. In either case, verify that `session` is empty before proceeding.

### Reconcile authentication after a D1 restore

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

## Google and login addresses

Google is redirect-only (`GOOGLE_REDIRECT_ONLY` otherwise). Pass exactly one of `allowedDomains` or `anyAuthoritativeAccount`, and register `<auth-origin>/api/auth/callback/google`. With public sign-up off, disable Users who must not sign in yet: an unverified User with no account and no session can be claimed by the Google owner of that address.

### Admit a new Google User

`google.admit: GoogleAdmissionHook` (`@kit/auth/factory`) runs only after token verification and only when neither a linked Google Account nor a same-email User exists. It receives `{ claims, request }` (verified `sub`, `email`, `email_verified`, optional `hd`; no provider token); treat the request as untrusted and log neither. Return `true` to admit; anything else or a throw answers `signup_disabled` with no write. It may run several times, concurrently: keep it a read-only decision (e.g. check an invitation) and grant access after sign-in through the App's authorized flow.

Adopt `login_addresses` before `loginAddresses: { enabled: true }` ([ADR-0031](../../docs/kit/architecture/adr/0031-verified-login-addresses.md)). It needs `emailPort` and `emailConfig`. Apps never write `login_address*` tables. Addresses are unique across Users and printable ASCII only. A reset through a verified secondary also spends the primary e-mail budget.

## E-mail rendering

`emailConfig.render` runs only after the token link passes `allowedOrigins`. Return `{ subject, text, html }`. Never put the token URL in `subject` or logs. A throw fails the send as `AUTH_EMAIL_RENDER_FAILED` with no fallback. Invitations do not use this hook.

## Abuse response / residual risks

### Better Auth throttle

The Kit D1 limiter is the only Better Auth limiter (`rateLimit.enabled: false`; the built-in one is per-isolate and would drop plugin rules). `createBetterAuthHandler()` applies it after `authorization.betterAuthMount`. A custom mount keeps the order: organization-route deny, `const settle = await throttleBetterAuthRequest(...)`, `auth.handler`, normal response handling, then `await settle?.(response, auth)` before returning. Skipping settlement keeps the stricter charge.

Counters live in shared D1 `rate_limit_buckets` (15 min). Exempt: exact `GET /api/auth/get-session` and `GET /api/auth/ok`. Google start and callback have separate address budgets (40). Other non-exempt requests share the address budget (20), including session-ending POSTs. E-mail paths share one budget per lower-cased address. Only exact `POST /api/auth/sign-in/email` repays its IP charge, after a 2xx/3xx that sets a new session cookie. A full bucket stays full. Refund failure keeps the response and the charge (`ba_address_refund_failed`).

`clientIp` trusts `cf-connecting-ip` only behind Cloudflare. IPv6 keys are the /64. `X-Forwarded-For` is never read. Pseudo IPv4 Overwrite Headers masks the prefix. No address shares `no-platform-ip`. D1 down is HTTP 500; the limit is never skipped.

Accepted residuals: cross-site GETs, a shared NAT or one IPv6 /64 can exhaust an address budget; twenty requests to a known address lock its sign-in and mail; alias variants have separate budgets; the e-mail key is unsalted SHA-256. Hourly purge deletes ≤500 rows whose window started ≥25 h ago. Missed runs, `rate_limit_purge_capped` and D1 Time Travel keep rows longer.

On 429 spikes, query `rate_limit_buckets` for `ba-auth%`. A full `no-platform-ip` bucket means no platform address. End sessions via [Retire hosted grants](../mcp/README.md#retire-hosted-grants); revoke keys too. Do not pass caller input to `auth.api.*`. Alert `audit_append_failed`.
