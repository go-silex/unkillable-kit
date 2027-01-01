---
title: 'ADR-0037 — Federated sessions are revalidated and closed one browser at a time'
status: accepted
normative: true
date: 2026-12-28
amended: 2027-01-01
axial: false
supersedes_notes: >
  2027-01-01: unkillablecompanies/unkillable-kit#1170 — D4 and D8 add an opt-in
  lifetime counted from the issuer's `auth_time`. Without it nothing changes.
related:
  - docs/kit/architecture/adr/0001-primary-axis-packages-compose-apps.md
  - docs/kit/architecture/adr/0008-kit-schema-identity-product-compose.md
  - docs/kit/architecture/adr/0035-optional-oidc-client.md
  - docs/kit/architecture/adr/0036-oidc-subject-bindings.md
  - packages/auth
  - 'go-silex/unkillable-kit#1044'
  - 'unkillablecompanies/unkillable-kit#1170'
summary: 'Opt-in freshness and logout notices for sessions opened from an OpenID sign-in; the App keeps the policy'
---

# ADR-0037 — Federated sessions are revalidated and closed one browser at a time

## Context

A session opened under [ADR-0036](./0036-oidc-subject-bindings.md) lives on after the issuer ends the person's session. Back-channel logout notices are sent once, best effort, so an App that relies on them alone keeps a session whose notice was lost. Closing sessions by person instead of by issuer session would close a later sign-in when a notice is late, and treating a logout as a suspension would revoke access nobody meant to revoke.

## Decision

1. `@kit/auth` owns freshness and logout of these sessions. [ADR-0001](./0001-primary-axis-packages-compose-apps.md) promotes a capability with two call sites or an ADR; this record is that ADR and claims no deployed consumer.
2. A row of the opt-in `oidc_sessions` set ([ADR-0008](./0008-kit-schema-identity-product-compose.md)) ties one App session to one issuer session (`sid`) and holds its last successful validation. It goes with the session. `createBetterAuth({ oidcSignIn: 'tracked' })` writes both rows in one batch; the App session, its generation and its cookie are those of any other sign-in.
3. Revalidation is a `prompt=none` authorization through the existing client. Only an answer naming the same issuer, subject and `sid` confirms the session. Freshness then counts from the request, so holding the answer back gains nothing. A different answer closes the session that asked. Anything else changes nothing.
4. The absolute lifetime counts from sign-in and no validation extends it. An App may add a lifetime counted from authentication (D8); the stricter one applies. The Kit has no default for any limit.
5. A logout token is validated with `jose`, an optional peer, against the issuer's current keys. With a `sid` it closes the sessions of that issuer session. With a subject alone it closes the subject's sessions whose sign-in is earlier than the token, comparing two times of the issuer's clock. Those times are in seconds: a sign-in of the same second is not closed but must be revalidated. A repeated token closes nothing more, so no token identifier is stored.
6. Closing sessions never changes the User, the credential generation, API keys or grants. Suspension stays an App decision, through account state.
7. The App calls the freshness check where its policy needs it. An App without the option behaves as before.
8. `oidcSignIn: 'tracked-auth-time'` also writes the verified `auth_time` in the tracking row, in the same batch, and opens no session without it. No validation changes it, and neither the token's issue time nor the local sign-in replaces it. The column is its own opt-in set, `oidc_session_auth_time`, so Apps that only track sessions have nothing to apply. A row without the value counts as expired when the App sets this lifetime. At the deadline the App asks for `prompt=login`, because an issuer session still open would answer with the same authentication.

## Alternatives rejected

- Notices alone: one lost request leaves a session open until it expires.
- Refresh tokens or UserInfo calls: the provider supports no `offline_access`, and the App would have to store provider tokens.
- A check inside every session read: the Kit would impose a duration and a policy on each route, and would need an answer for API requests, which cannot follow a redirect to the issuer.
- A separate table, or a stored deadline, for the authentication lifetime: the first is a second session record to keep consistent, the second fixes the App's policy at sign-in.
- A new module in the `oidc_sessions` set: every App that recorded the set would receive a migration for a limit it does not use.
- A table of received token identifiers: it adds writes and cleanup to refuse repeats that already do nothing.

## Known limits

- A route that omits the check accepts the session until it ends.
- A notice received while a sign-in is being completed finds no session to close. The next revalidation closes it.
- The issuer must send `sid` in ID tokens, and `auth_time` for D8.
- `'tracked'` without the limit ignores the recorded authentication time, so it is not a rollback target for an App that adopted D8. The check holds the limit, not a cleanup: every version that serves requests must enforce it.
- An issuer session is identified by issuer and `sid`, whatever the client. If one App database holds sessions of two clients of the same issuer, a notice to either closes the sessions of both.
