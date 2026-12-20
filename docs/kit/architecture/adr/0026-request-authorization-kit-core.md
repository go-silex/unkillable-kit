---
title: 'ADR-0026 — Load a closed Kit authorization core at the route guard'
status: accepted
normative: true
date: 2026-11-25
axial: false
summary: 'Closed Kit authorization core loaded at the route guard; Product policy after admission'
---

# ADR-0026 — Load a closed Kit authorization core at the route guard

## Context

Fusing every authorization fact, including Product policy, into one batch planned before Hono dispatched the route made the Kit a second router. Overlapping routes and a guarded prefix with no endpoint became `503`. A broken Product schema masked core `404` and `403`. A fingerprint of projected rows was not the Product's visibility. Hosted tools could not select their Organization at dispatch. Products own their policy; the Kit should not compile it.

## Decision

The Kit loads a closed core after Hono has routed, on the first Kit guard or identity helper, in one D1 `batch` on the primary: credential identity, account state, Platform Role, and, for the selected Organization, status, kind, membership, Organization Role and Module map, plus the Impersonation delegation when enabled. The load is memoised for the request, including failure, and never crosses requests. A request loads at most twice (authentication, then Organization). The second load must reproduce the identity the first admitted; any other difference except a decided refusal is unavailable. A database failure or duplicate required row is `503`, not absence. No authorization read runs in global middleware, and there is no endpoint planner.

The selection is the routed `orgId`, otherwise `X-Org-Id`; both must agree. A repeated header is refused. A server-chosen Organization makes a path or header that names another a `403`, never a silent switch ([ADR-0003](./0003-multi-tenant-rbac-modules.md)). A key binding, hosted designation or delegation must match the selection and never supply a missing one. The Better Auth active Organization is neither a selector nor a binding. Identifiers compare exactly, with no trim or case fold.

The App owns its Module registry. The Kit accepts no App-supplied Module descriptors. Unavailable is `404`; a missing grant is `403`. The audited super-admin bypass can skip membership and that membership's grant, not the active Organization or effective availability, and never repairs a grant. Hooks (key route scope, Impersonation fence and attempt audit) judge the request, not which guard is running. A hook that cannot decide is `503`, distinct from a denial.

Each admitting guard publishes a frozen view of stages already admitted. The view holds no cookie, key, token or raw row. Product code reads it after the Kit guards it needs and can only narrow Kit authority. Product SQL, fingerprints and conflict status stay in the Product. Capability Grant minting stays on its own session-only path ([ADR-0005](./0005-flows-platform-agentic-workflows.md)).

Hosted MCP keeps outer admission on the provider ([ADR-0015](./0015-mcp-remote-oauth-worker.md)). A tool designates its Organization at dispatch from validated input or a server default, never from an arbitrary method or header. The Kit builds the dispatched request with no cookie or `Authorization`; the App claims that association once. Eight dispatches per outer request. A request denial does not revoke; a decided token-exchange denial revokes that grant; unavailability never revokes.

Absorbed from the retired per-request snapshot: the Kit verifies the Better Auth cookie itself (exact wire name, including `__Host-` when secure cookies are on; Web Crypto HMAC; no `getSession`, refresh or cookie write on the request path) and verifies API keys in constant time with no cookie fallback; a nonempty Bearer keeps priority, and an attached Impersonation delegation refuses any Bearer scheme. Root proves one resolved `better-auth` version per App, including enrolment and issuer provenance, and requires each issuer `Set-Cookie` exactly once, with the same value and attributes, in the mounted sign-in response.

## Rejected alternatives

Extending the pre-dispatch planner and Product read language. Calling native `getSession` on the request path before measurement. A dispatch helper that runs Product policy beside the tool. Caching facts across requests, which would change revocation.

## Invariants

- Freshness is next-request: sign-out, revocation, disable, membership removal, suspension and grant removal apply to the next load.
- No Kit fact is returned or logged on a Kit refusal. A Product fact never mints or widens a Capability Grant.
- A parsed Bearer never falls back to a cookie. Impersonation does not borrow the actor's Platform Role or bypass.
- The native Better Auth mount sits behind the Kit `betterAuthMount` guard, which refuses Kit API keys, hosted MCP claims and non-recovery Impersonation there.
