---
title: 'ADR-0015 — Remote MCP uses Streamable HTTP + Worker-issued OAuth tokens'
status: accepted
normative: true
date: 2026-09-16
amended: 2026-12-08
axial: false
summary: 'Hosted Streamable HTTP + Worker-issued MCP OAuth token'
---

# ADR-0015 — Remote MCP uses Streamable HTTP and Worker-issued OAuth

## Decision

**D1.** Three classes stay distinct: Better Auth cookies, org-bound `sk_`, and MCP tokens from the Worker's own authorization server. Human login does not make Better Auth the MCP resource server. HMAC stays retired ([ADR-0002](./0002-session-hmac-interim-vs-better-auth.md) D2). An `sk_` is never an OAuth token, exchanged for one, or stored by the provider. Do not present a cookie or Google access token as MCP Bearer.

`apiKeyBearer` is off by default (`/mcp-key` is then 404). `/mcp` is always OAuth-only: `Bearer sk_…` gets the OAuth challenge. On `/mcp-key` an `sk_` is admitted only for surface `mcp` and only if valid as on REST. Keys record `rest`, `mcp` or both; the Product chooses the default. Earlier keys stay REST-only. Deny by default. Dispatch in process as that key, same scopes and grants as REST. Any other Bearer is 401, 403 or 503, with no OAuth fallback. No grant, token, consent or KV write. Strip `Authorization` before transport. One route must not guess the family from the Bearer shape.

**D2.** `@kit/mcp/hosted` is the authorization server. Tokens carry human identity only, not organization, grants or spend. Browser logout does not revoke MCP grants. Only `mcp` is granted. Implicit flow and token exchange are off. Redirected errors wait for identity authentication.

Optional `grantAdmission` is deny-only: refuse an existing grant on authenticated `/mcp`, code exchange or refresh. It mints nothing and changes no identity, scope, audience, TTL or consent. It does not run on authorize. Omission keeps every other behavior. Exchange refusal revokes; `/mcp` refusal does not. An undecidable predicate must throw, not return `false`. A revoked client must authorize again. `OAUTH_KV` writers are trusted. Admission is not atomic. A targeted denial must outlast every redeemable code, access token and refresh of that grant, including a concurrent re-save. A missing grant record is not cleanup. Revocation is KV-strength.

The shell requires `DB` on the same authentication database and checks live account state on resolve, every authenticated MCP request, and every code or refresh exchange. Disabled, missing or unreadable state is refused. This is not optional with `grantAdmission`. Hosted Apps must add the binding and migration before upgrading. Work admitted before a concurrent disable may finish.

**D3.** `McpIdentityPort.resolve` answers who the human is, or returns a redirect to existing Better Auth login. It never mints. The kit adapter uses a session-gated one-time identity ticket (hashed, short TTL). The ticket is not an MCP token, a Better Auth cookie or a Google access token. The User is checked again at redemption. `resolve` returns the credential generation read in the statement that found the session live. The shell admits it only while it is current and binds the grant to it. A result without one is refused before consent or code.

**D4.** CIMD is preferred. Production-shaped hosts refuse open DCR. Localhost and dev may use it.

**D5.** Consent defaults to always-show. `consentPresentation` does not change whether consent is required. `grantAdmission` never runs on `/authorize` and cannot show, skip or force the page. Allow can still yield `invalid_grant` at exchange, which revokes that grant. Disclosures are policy, not enforcement. Branding must be trusted static images. No renderer, callbacks, CSS, external URLs or form overrides. A CIMD client always sees the page. Skip requires a product-registration receipt. Bare `createClient` must be re-registered through `createProductClient` to skip. Demo-loopback skip is only the caller-declared email on a non-production loopback host, not a package default. Single use is KV-strength best effort.

**D6.** Unauthenticated or unadmitted requests execute no tools. `register` and effect annotations are not authorization. Connect is not spend. Organization is not on the OAuth token (ADR-0003). Reserved paths cannot fall through. Cloudflare Access must exclude every reserved path.

**D7.** Stdio `whoami` verifies an `sk_` through the API. Hosted `whoami` reports the OAuth User or, on the key route, the key subject with `keyPresent: true`. It never returns the key. Missing identity must not leak an `sk_`.

**D8.** `@kit/mcp/hosted` owns the shell. No `@kit/mcp-oauth` package. Products compose it. Identity, tools and routes stay caller-owned. `consentPresentation` and `grantAdmission` have exceptions for those seams alone. `isReservedPath` may refuse reserved paths and must never implement OAuth or MCP or serve SPA content there. Neither exception waives the second-consumer gate for another seam, or authorizes publication. In-process dispatch follows [ADR-0026](./0026-request-authorization-kit-core.md#decision) (hosted MCP selects the Organization at dispatch). No grant, consent, claim or scope changes. `fallthrough` may co-locate the shell, is not a sandbox, and never receives reserved paths. Any script on that origin can mint a grant that outlives the session. User content or third-party script requires a dedicated Worker. Deployed composes set `ENVIRONMENT` to production or staging and `MCP_PUBLIC_URL` to the public HTTPS origin. Bind `OAUTH_KV` and `DB`. CIMD requires `global_fetch_strictly_public`. One dogfood app. An executed Worker proof is required before an end-to-end claim.

**D9.** `bun run smoke:mcp` is the stdio JSON-RPC probe. It does not claim HTTP or OAuth.

## Rejected

Token passthrough; HMAC revival; organization or spend on the token; an empty OAuth package; Access in front of `/mcp`; open DCR in production; copying provider construction; `grantAdmission` returning `false` when unknown; one route for both families; `identity` as authority instead of App guards.
