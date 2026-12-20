---
title: 'ADR-0003 — Multi-tenant organization, platform RBAC, dual-level modules'
status: accepted
normative: true
date: 2026-07-17
amended: 2026-12-11
axial: false
summary: 'Organization tenancy, platform RBAC and dual-level modules'
---

# ADR-0003 — Multi-tenant organization, platform RBAC, dual-level modules

Tenancy and authorization on a [ADR-0002](./0002-session-hmac-interim-vs-better-auth.md) session.

## Decision

**D1.** Tenant is always `organization` (client or internal; `active`, `suspended`, `archived`). No solo-client table.

**D2.** Better Auth owns identity, sessions, organizations, memberships and invitations. The kit owns platform roles, the catalogue, per-org enablement and grants. Org-bound `sk_` where allowed. No HMAC path.

**D3.** `owner > admin > member > reader`. Seeds are defaults. Authorization reads per-org grants. Unconfigured role strings are rejected.

**D4.** Custom roles are per organization and are read before a flows grant is minted. No null-org grant rows. Templates are copy-on-create. `flows` seed writes for owner and admin only.

**D5.** `super_admin` configures the catalogue and may hold explicit cross-org support flags. Staff need membership. Absent platform role is no privilege. Org admins cannot set platform roles or availability.

**D6.** No `org_grants`. No membership → 404.

**D7.** The app owns the registry. No product-domain strings in packages. Org enablement requires availability plus org admin or `manage_modules`, server-enforced when exposed.

```text
can = active org AND (membership grant OR audited super_admin bypass) AND available AND enabled
```

A membership write needs a write grant. Support bypasses membership, not org status, availability or enablement ([ADR-0026](./0026-request-authorization-kit-core.md)). Do not drop `kit_modules` while `@kit/auth/repos/modules` has a reader. A drop is its own contract migration.

**D8.** Route `orgId`, else validated `X-Org-Id`; both must agree. A server-chosen Organization is explicit, never a fallback. Mismatch is 403, never a silent switch (ADR-0026 D2). No active-org fallback; `set-active` is denied (D10). Tenant queries fail closed. Kennel `demo_items`, `demo_notes` and demo uploads MUST NOT take `organization_id` or `requireOrgContext`.

**D9.** Support reads need per-guard opt-in and audit (actor, org, action, requestId). Writes default off: named routes, write opt-in, audit. Staff never bypass membership.

**D10.** Kit APIs write invitation rows. Every Better Auth organization route, including future prefix routes, is denied before throttle or handler ([mount contract](../../product-consumer-contract.md#better-auth-mount)). No owner or platform role. Inviter role caps roles. Email-bound, single-use, 7-day TTL. Session, not `sk_`. Cross-tenant delete is 404. Send failure cancels.

**D11.** One organization per key. Recheck membership and active org on every use. Subject-global keys are forbidden. Minting requires a session unless policy says otherwise. Kennel has no `organization_id`.

**D12.** Compose guards. Protected by default. 404 on cross-tenant IDOR; 403 on management denial.

**D13.** No empty `@kit/rbac` or `@kit/tenancy`. Promote only at two call sites or a superseding ADR.

**D14.** Demo seed is dogfood, not a product vocabulary.

### D15 — Session-bound impersonation

Platform V1 is default-deny, not D9. Independent `read`/`write` per internal Platform Role. Both users share the active Organization. Subject has no Platform Role. No self or chains. Operator session stays; the row pins session, actor, subject, Organization and mode and issues no credential. Recheck session, membership, role, permission and grants every request. No privilege union. Reads do not initialize rows. Excluded: account/security, invitations, keys, MCP/OAuth, durable flows, subject-owned routes, including effectful GETs. `X-Impersonation-Id` or `none` is a fence, never a credential. Stale context must not run as another principal, including Bearer fallback. `/api/me` recovers; stop uses the real session. Revoked authority is recovery-only. Attempt before dispatch or do not dispatch. Stop is not rollback. One subject per session. No consent, notice, expiry or step-up. Do not modify `0024_impersonation.sql`.

Organization representation is read-only, default off, per App. Schema, user admin and V1 never enable it. A disabled App refuses starts and ignores another App's row.

Start on the actor's web session as org `owner` or `admin`. Subject is another active member with neither role and no Platform Role. Confirm App, Organization, subject and read-only; start must match. Not consent. No subject credential. Refuse self, chains and replacement without return.

Recheck enablement, session, both users, both memberships, org status and both predicates every request. Route org must agree with D8 and ADR-0026. Reads use only the subject's grants, side-effect-free. No rights union, platform role, support bypass or actor fallback. Refuse writes, hidden effects, lazy init and the V1 excluded surfaces. Missing facts never admit.

End on return, sign-out, session loss, eligibility loss, disablement, or 60 minutes (App-configurable) from start or the last intentional admitted read. Polling, prefetch, refresh, retries, keepalives, probes and denials do not extend it. Client clock is not activity. Disqualification is permanent. Expiry must be atomic. Not rollback.

A stale fence must not become the actor, another subject or Bearer. Recover on the real session; fresh `/api/me` before business access. No session → sign-in.

Start commits delegation, audit and the subject journal. The subject reads who and when in their own session. Account-scoped; leaving the org does not hide it. No per-request audit or other entries. Document retention before opt-in. Those schema ids do not enable it. Bind to App identity.

## Rejected

Kit-owned org tables; solo-client tables; platform roles via invite; staff without membership; default write-all; subject-global keys; active-org cookie as authority; static-ACL-only enablement; an empty RBAC package.
