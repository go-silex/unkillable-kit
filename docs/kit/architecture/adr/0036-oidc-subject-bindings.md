---
title: 'ADR-0036 — A verified OpenID subject signs in one existing User'
status: accepted
normative: true
date: 2026-12-28
axial: false
related:
  - docs/kit/architecture/adr/0001-primary-axis-packages-compose-apps.md
  - docs/kit/architecture/adr/0002-session-hmac-interim-vs-better-auth.md
  - docs/kit/architecture/adr/0008-kit-schema-identity-product-compose.md
  - docs/kit/architecture/adr/0035-optional-oidc-client.md
  - packages/auth
  - 'go-silex/unkillable-kit#1043'
summary: 'A verified OpenID subject signs in one existing User; the App decides the binding'
---

# ADR-0036 — A verified OpenID subject signs in one existing User

## Context

[ADR-0035](./0035-optional-oidc-client.md) gives App policy a verified issuer and subject. The App still needs a durable link from that pair to its own User, and a session from the one session stack ([ADR-0002](./0002-session-hmac-interim-vs-better-auth.md)). Writing either by hand risks a race between two Users, a link by email, or a session without the credential generation.

## Decision

1. `@kit/auth` owns the link and the session. [ADR-0001](./0001-primary-axis-packages-compose-apps.md) promotes a capability with two call sites or an ADR; this record is that ADR and claims no deployed consumer.
2. A binding is a row of the opt-in `oidc_subjects` schema set ([ADR-0008](./0008-kit-schema-identity-product-compose.md)). Its keys give a subject at most one User, and a User at most one subject per issuer, whatever the writer. It refers to the canonical `user` table and is not a second user store.
3. Binding requires an active User and never moves an existing binding. Better Auth neither reads nor deletes bindings, so another sign-in method cannot create or remove one.
4. Native Google sign-in is the only direct path for subjects Google issues; the table refuses them. Bindings serve every other issuer, including one where the person signs in with Google. No subject can then belong to both paths, and Google sign-in code and sessions are unchanged.
5. The App decides which User to bind and which proof it accepts. The Kit creates no User, membership or grant, and never reads an email to find a User.
6. `createBetterAuth({ oidcSignIn: true })` adds a server-only call without an HTTP route. The App passes the User it admitted; the call opens a session only if the subject is bound to that active User. Session hooks, credential generation and cookies are those of any other sign-in.
7. Without the set, sign-in is unchanged. With it, a trigger refuses a new provider link to a bound User whose email is unverified, because an email match must not claim that User. It belongs to the set, not to the option: turning the option off stops sessions from bindings and keeps the guard, because the bindings remain. Credential rows are exempt, so password reset is unchanged.
8. The session does not count as a fresh password sign-in for an App that is also an OpenID provider.

## Alternatives rejected

- Better Auth's `account` table already has a unique issuer and subject, but native Google sign-in writes the same pairs from an email match, a first magic link deletes the rows of an unverified User, and `unlink-account` counts every row as a usable sign-in method.
- Accepting Google subjects in both paths needs uniqueness across two tables and a link check inside Google session creation, for every App that uses Google.
- Better Auth's generic OAuth sign-in links by email and creates Users in the callback.
- An HTTP sign-in route would accept an issuer and subject from the browser.

## Known limits

- The Kit does not remove or move a binding. Disabling the User ends its access.
- A binding outlives a first email verification, which removes the User's other earlier sign-in methods. The App must not take a session of a User with an unverified email as proof for a binding.
- An App cannot bind a subject issued by Google; it uses native Google sign-in and its rules.
- An App that passes its own `user` table to the factory cannot use the set.
