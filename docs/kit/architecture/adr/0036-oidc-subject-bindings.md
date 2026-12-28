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
2. A binding is a Better Auth `account` row holding the issuer and subject. The core unique index on (`issuer`, `account_id`) is the only rule for who a subject is. There is no new table or schema set.
3. A subject belongs to at most one User, and a User holds at most one subject per issuer. Binding checks and writes in one statement, requires an active User and never moves an existing binding.
4. The App decides which User to bind and which proof it accepts. The Kit creates no User, membership or grant, and never reads an email to find a User.
5. `createBetterAuth({ oidcSignIn: true })` adds a server-only call without an HTTP route. The App passes the User it admitted; the call opens a session only if the subject is still bound to that active User. Session hooks, credential generation and cookies are those of any other sign-in.
6. Without the option, sign-in is unchanged. The session does not count as a fresh password sign-in for an App that is also an OpenID provider.

## Alternatives rejected

- A binding table would be a second home for provider identities beside `account`, with its own migration.
- Better Auth's generic OAuth sign-in links by email and creates Users in the callback.
- An HTTP sign-in route would accept an issuer and subject from the browser.

## Known limits

- Rebinding is not provided. A User with several sign-in methods can remove a binding through Better Auth's `unlink-account`, and a magic link to a User with an unverified email removes their Accounts. The subject is then missing, and the App decides again.
