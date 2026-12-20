---
title: 'ADR-0002 — SessionPort: Better Auth only + Bearer sk_ dual-path'
status: accepted
normative: true
date: 2026-07-12
amended: 2026-12-09
axial: false
summary: 'Better Auth browser sessions + Bearer `sk_` dual path'
---

# ADR-0002 — SessionPort: Better Auth only + Bearer `sk_` dual-path

## Context

Browser sessions and machine credentials must not be two session stacks. Organization, RBAC and modules require Better Auth.

## Decision

### D1 — Browser session = Better Auth only

Browser sessions use Better Auth cookies, never SPA localStorage tokens. Machine authentication uses Bearer `sk_` credentials hashed at rest. When both are present, Bearer is preferred.

### D2 — HMAC retired

HMAC sessions must not be revived.

### D3 — SessionPort

Better Auth issues cookies; `SessionPort` only resolves and clears them. Cookie naming uses the shared source of truth, never a hardcoded name. The resolved `SessionPayload` carries the verified Better Auth `sessionId`, never the cookie token. Impersonation binds to that record without minting a target session ([ADR-0003 D15](./0003-multi-tenant-rbac-modules.md#d15--session-bound-impersonation)). Custom port fixtures must preserve this provenance. `SessionPort` is the parse boundary, not a multi-adapter plug.

### D4 — Secrets fail closed

- `BETTER_AUTH_SECRET` is required (minimum length enforced) outside pure unit mocks.
- `BETTER_AUTH_URL` is required outside `development` | `test`, or a documented derived base URL.
- Never infer auth mode from secret presence.
- Kit placeholder secrets are forbidden when `ENVIRONMENT` is `staging` | `production`.

### D5 — Mount

Products follow the [Better Auth mount contract](../../product-consumer-contract.md#better-auth-mount). Never route caller input to `auth.api.*` or `auth.fetch` to bypass the throttle. Better Auth's limiter is disabled by the kit factory; missing the kit throttle leaves the mount unthrottled.

### D6 — Credential comparison

Any comparison of a secret, or of a digest derived from one, must use `timingSafeEqualHex`, never ordinary equality. This applies to `sk_` verification; passwords belong to Better Auth. Length mismatch returns false before the byte loop: digest length is an accepted leak. Lookup-path timing is not claimed. If a lookup distinguishes something an attacker does not already possess, fix the call site.

### D7 — Remote MCP is ADR-0015

Browser cookie and Bearer `sk_` are unchanged. Remote agents store a Worker-issued MCP access token ([ADR-0015](./0015-mcp-remote-oauth-worker.md)). This section does not authorize HMAC revival, token passthrough, or using `sk_` as MCP OAuth. An `sk_` is admitted on hosted MCP only on the ADR-0015 D1 opt-in `/mcp-key` route.

### D8 — Verification and magic-link GET

Verification identifiers use an unsalted digest suitable for high-entropy tokens, not low-entropy secrets. Password reset revokes all sessions, including other devices. Better Auth origin checks are on in production and tests.

Retain `GET /magic-link/verify`. Accepted residual: an attacker who owns an account and obtains its link can induce a victim to open it within the default five-minute TTL and sign the victim into the attacker's account. Origin checks allow relative callback URLs; the cross-site navigation gate applies to the magic-link POST, not verification. SameSite=Lax does not stop that navigation. Single-use consumption, default-disabled public signup and the kit throttle limit the attack; they do not prevent it. Revisit if sensitive pre-login input is collected, magic link is the primary login, or prefetch consumes links. Existing plain verification rows stay readable until expiry. Rows from an older plugin are incompatible: request a new link.

### D9 — Auth cookies are `__Host-`

`__Secure-` only requires `Secure`. A page on any subdomain of the registrable domain can set a same-name cookie with `Domain` and shadow the session (login CSRF) or plant OAuth state. `originGuard` blocks same-site CSRF on cookie-authenticated mutations; it does not stop cookie tossing.

With secure cookies (staging and production), every Better Auth cookie is `__Host-`: `Secure`, `Path=/`, no `Domain` — session, `dont_remember`, OAuth state, session-data cache, and the OIDC logout confirmation. The Kit reads only those exact names. Development and tests keep unprefixed names. `originGuard` must recognise the logical name and its `__Host-` form; a guard that stops recognising the issued cookie silently stops rejecting cookie-authenticated mutations without `Origin`.

Readers trim only spaces and tabs around a cookie name, as browsers do. A name such as `\u00a0__Host-kit_session` is not a `__Host-` cookie; JavaScript `trim()` would accept it. Better Call's parser carries a Kit patch; an upgrade must carry it forward.

Residual — cookie bombing: a sibling host can still set many or large `Domain` cookies, reject requests as too large, or evict the session cookie. The Kit also relies on the browser refusing a nameless cookie whose value starts with `__Host-`. The only complete fix is not to share a registrable domain with untrusted content.

## Rejected

HMAC or a second password stack; session tokens in localStorage; inferring auth from secrets; hardcoding the cookie name; `hashApiKey` for passwords; claiming lookup-path constant time; presenting a Better Auth cookie as hosted MCP Bearer.
