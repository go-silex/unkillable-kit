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

Each session stores the generation verified at creation. Reads require a match in the same statement. A password write, a disable, or [hosted-grant retirement](../mcp/README.md#retire-hosted-grants) raises it and ends sessions; enabling a User again does not revive them. A password change ends all other sessions in the same write; a reset ends all. Cookie cache and secondary storage stay off: a session served from either would skip the check.

### Pause and drain the fleet

The [starter maintenance page](../../apps/starter-api/README.md#optional-maintenance-mode) does not replace this edge barrier: a zone WAF custom rule with action **Block** in each affected zone.

1. **Cover every entrance**: every hostname and custom domain of the Workers sharing the auth D1 (web, API, identity ticket, MCP), public relays, and Preview URLs on custom domains. The zone rule does not cover `*.workers.dev`, Preview or Version URLs: disable or block them separately. Keep every block through redeploys.
2. **Allow only anonymous checks**: exact read-only `GET /health` and the uncached version check, no query, from the operator's IPv4 and IPv6 egress only. Block those paths too when `Cookie` or `Authorization` is present (`any(lower(http.request.headers.names[*])[*] in {"cookie" "authorization"})`) or headers are truncated. No earlier rule may exempt traffic.
3. **Stop internal traffic**: the WAF does not stop Cron Triggers, Queue consumers, Workflows, service bindings or same-zone subrequests. Suspend any that issue or use credentials or write auth or session-derived state (a Cron change can take 15 minutes). The rate-limit purge Cron may run. Record why each remaining job is safe.
4. **Verify and drain**: wait ≥120 s after the last block; sweep every route twice from two egress points; confirm checks are blocked with credential headers and from unlisted egress; confirm the block in WAF Security Events (an App refusal is not proof). Let in-flight work finish and close authenticated streams.
5. **Lift last**: once intended builds serve and any [hosted-grant checks](../mcp/README.md#retire-hosted-grants) pass, reopen verified routes only, keep fixed-version URLs closed, disable the rule last and keep it saved. Resume paused jobs after the checks.

If a Worker secret changes while paused, repeat the [routing check](../../docs/kit/deploy-cloudflare.md#deploy-verify) before the next step.

### Cut over to v0.26.0

Prepare the `core` schema sync and list every Worker sharing the auth D1. Then: pause and drain; apply `session_credential_generation` (existing sessions keep stamp `-1`, which v0.26.0 refuses; never backfill stamps); deploy v0.26.0 to every such Worker; verify each serves only that build at 100 % (one response does not prove a gradual rollout); [retire hosted grants](../mcp/README.md#retire-hosted-grants) while paused; reopen. Users and MCP clients sign in again.

### Roll back to v0.25.0

v0.25.0 ignores the stamp; for a code-only rollback leave the column. Under the same barrier: [end sessions](#end-sessions-during-maintenance), retire hosted grants, switch and verify every Worker, then reopen. For a data rollback, [recover the migration](../../docs/kit/deploy-cloudflare.md#recover-a-migration) and [reconcile](#reconcile-authentication-after-a-d1-restore) before reopening.

### End sessions during maintenance

With the OpenID provider, from a trusted API-App operation, await `endOidcUserSessions(auth, userId)` (`@kit/auth/oidc-provider`) for each distinct `session.user_id` before any direct delete; on failure stay paused, never substitute a raw delete. Without it, `DELETE FROM session` on the remote auth D1. Verify `session` is empty.

### Reconcile authentication after a D1 restore

A D1 restore brings back User generations and session rows, but not hosted MCP OAuth KV; bulk grant retirement alone is not enough. One window is one uninterrupted barrier.

1. **Open**: pause and drain. Before the first restore, export `SELECT id, credential_generation FROM "user"` from the current remote D1, verify it and store it outside D1 with restricted access, in the cumulative recovery record.
2. **Restore while paused**: keep that export unchanged through retries and undo; never replace it with one from the restored database. If the bookmark predates the column, apply the `core` migration and treat the initialized value as restored.
3. **Raise generations**: with hosted MCP, first [verify MCP routing and D1](../mcp/README.md#verify-mcp-routing-and-d1). Per User ID, set the generation strictly above the restored value, the exported value and any verified upper bound. An ID absent from the export needs a separately verified pre-restore bound. Never backfill session stamps.
4. **Reconcile unmatched Users**: keep restored IDs without a verified bound disabled and reapply after every restore. Clear one only with a recorded, verified historical bound (never inferred from a restored or disabled row); otherwise it stays disabled and re-enrollment uses a new ID.
5. **Verify and reopen**: check written generations and dispositions, apply the serving schema, verify the fleet. If a serving build ignores the stamp, end all restored sessions first. With hosted MCP repeat the routing and D1 check. Reopen. Any later restore, undo included, opens a new window with a fresh export.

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
