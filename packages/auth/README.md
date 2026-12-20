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

Each session stores the generation verified at creation. Reads require a match in the same statement. A password write, a disable, or [hosted-grant retirement](../mcp/README.md#retire-hosted-grants) raises it and ends sessions. Cookie cache stays off. v0.25.0 ignores the stamp: on a code-only rollback, leave the column.

## Google and login addresses

Google is redirect-only (`GOOGLE_REDIRECT_ONLY` otherwise). Pass exactly one of `allowedDomains` or `anyAuthoritativeAccount`, and register `<auth-origin>/api/auth/callback/google`. With public sign-up off, disable Users who must not sign in yet: an unverified User with no account and no session can be claimed by the Google owner of that address. `google.admit` is read-only.

Adopt `login_addresses` before `loginAddresses: { enabled: true }` ([ADR-0031](../../docs/kit/architecture/adr/0031-verified-login-addresses.md)). It needs `emailPort` and `emailConfig`. Apps never write `login_address*` tables. Addresses are unique across Users and printable ASCII only. A reset through a verified secondary also spends the primary e-mail budget.

## E-mail rendering

`emailConfig.render` runs only after the token link passes `allowedOrigins`. Return `{ subject, text, html }`. Never put the token URL in `subject` or logs. A throw fails the send as `AUTH_EMAIL_RENDER_FAILED` with no fallback. Invitations do not use this hook.

## Abuse response / residual risks

### Better Auth deny-by-default

The Kit D1 limiter is the only Better Auth limiter (`rateLimit.enabled: false`; the built-in one is per-isolate and would drop plugin rules). Order: organization-route deny, `throttleBetterAuthRequest`, `auth.handler`, then `await settle?.(response, auth)`. Skipping settlement keeps the stricter charge.

Counters live in shared D1 `rate_limit_buckets` (15 min). Exempt: exact `GET /api/auth/get-session` and `GET /api/auth/ok`. Google start and callback have separate address budgets (40). Other non-exempt requests share the address budget (20), including session-ending POSTs. E-mail paths share one budget per lower-cased address. Only exact `POST /api/auth/sign-in/email` repays its IP charge, after a 2xx/3xx that sets a new session cookie. A full bucket stays full. Refund failure keeps the response and the charge (`ba_address_refund_failed`).

`clientIp` trusts `cf-connecting-ip` only behind Cloudflare. IPv6 keys are the /64. `X-Forwarded-For` is never read. Pseudo IPv4 Overwrite Headers masks the prefix. No address shares `no-platform-ip`. D1 down is HTTP 500; the limit is never skipped.

Accepted residuals: cross-site GETs, a shared NAT or one IPv6 /64 can exhaust an address budget; twenty requests to a known address lock its sign-in and mail; alias variants have separate budgets; the e-mail key is unsalted SHA-256. Hourly purge deletes ≤500 rows whose window started ≥25 h ago. Missed runs, `rate_limit_purge_capped` and D1 Time Travel keep rows longer.

On 429 spikes, query `rate_limit_buckets` for `ba-auth%`. A full `no-platform-ip` bucket means no platform address. End sessions via [Retire hosted grants](../mcp/README.md#retire-hosted-grants); revoke keys too. Do not pass caller input to `auth.api.*`. Alert `audit_append_failed`.
