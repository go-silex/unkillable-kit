---
title: 'ADR-0031 — Verified login addresses on one stable User'
status: accepted
normative: true
date: 2026-12-13
axial: false
summary: 'Verified login addresses on one stable User; the Kit owns proof and primary selection'
---

# ADR-0031 — Verified login addresses on one stable User

## Context

One person may control several email addresses and must sign in to the same User through any verified one, and choose which address receives recovery mail, without losing an existing sign-in method or changing Organization access. Sign-in already reads and writes `user.email` inside `@kit/auth`. A Product address book the Kit does not read would drift from uniqueness, recovery and provider linking.

## Decision

The capability lives in `@kit/auth` and an opt-in catalog set. It adds no package and no App path on the sign-in write. The Kit owns proof, uniqueness, resolution and primary selection. Apps keep UI, recipient policy, invitations, memberships and Roles. This record is the promotion basis ([ADR-0001](./0001-primary-axis-packages-compose-apps.md)); it claims no second deployed consumer.

The User id is stable. Every User has exactly one primary in `user.email`. A secondary exists only after a completed proof and is always verified. A pending request confers nothing. An unverified primary is reserved by its account but is not verified control. No operation here verifies a User except a completed primary proof or a promotion.

Normalization is trim and lower-case of the whole address, printable ASCII only, with no alias folding. A normalized address is the primary or a secondary of at most one User, and a User holds it at most once. The database enforces that in the writing statement. Nothing merges Users. Pending requests of different Users may coexist and reserve nothing.

Proof is a high-entropy single-use token, at most one hour, stored as a digest. `GET` never consumes it; the signed-in requester confirms with `POST`. Completion and the verified-secondary insert commit together; if any User already holds the address, nothing is written. A proof grants no session, membership or primary change. A primary proof sets `emailVerified` on that same unverified primary and keeps Accounts and sessions. Promotion, in one batch, makes a verified secondary the primary and the former primary a verified secondary of the same User. It is refused while a recovery reservation for that User is live.

With the opt-in, password and magic-link sign-in resolve a verified secondary to the same User. Reset mail goes only to the current verified primary. Google first-time linking matches the primary only; a verified secondary of an already linked Account is admitted, and an unlinked secondary does not create a User. Signing in never changes the primary. Transport restrictions do not read mail purpose ([ADR-0004](./0004-email-transport-cf-default.md)). The opt-in is off by default and enables proof, promotion, resolution and purpose tags together. Adopt only after a read-only collision check, schema apply, deploy to every Worker on that auth D1, then enable every mount together. A missing address store fails closed and never treats the address as unknown. Addresses change no authority ([ADR-0026](./0026-request-authorization-kit-core.md)).

## Rejected alternatives

A Product-owned address book. Merging Users by address. Better Auth change-email, which drops the former primary. Storing secondaries as provider Accounts. A new package that would have to hook `@kit/auth` internals.

## Invariants

- One primary per User in every committed state. No transfer and no merge.
- Unverified control is not sign-in authority for a secondary, and a pending request is invisible to every lookup.
- Recovery handoff reserves the current primary; a lost race cancels the obsolete send and never redirects it.
- Errors and logs carry codes and User ids, never an address, token or link.
