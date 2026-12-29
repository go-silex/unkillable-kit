---
title: 'ADR-0038 — Optional passkeys for existing Users'
status: accepted
normative: true
date: 2026-12-29
axial: false
related:
  - docs/kit/architecture/adr/0001-primary-axis-packages-compose-apps.md
  - docs/kit/architecture/adr/0002-session-hmac-interim-vs-better-auth.md
  - docs/kit/architecture/adr/0008-kit-schema-identity-product-compose.md
  - packages/auth
  - 'go-silex/unkillable-kit#1106'
summary: 'Opt-in passkeys in the Better Auth factory: the extension owns WebAuthn, the Kit admits the holder'
---

# ADR-0038 — Optional passkeys for existing Users

## Context

An App that wants passkeys cannot add them to `createBetterAuth`, whose plugin list is closed. It would have to build a second authentication stack beside the Kit's session, account and generation rules. Better Auth maintains a passkey extension, but its defaults only prefer user verification, let the client ask for a session at enrollment, and open a session even if the credential is removed while the sign-in is being verified.

## Decision

1. Passkeys are one explicit option of the factory, `passkeys`, built by the optional entry `@kit/auth/passkeys`. [ADR-0001](./0001-primary-axis-packages-compose-apps.md) promotes a capability with two call sites or an ADR; this record is that ADR and claims no deployed consumer. The factory accepts no other plugin, and only that entry can build the option.
2. `@better-auth/passkey`, an optional peer, owns WebAuthn. The Kit owns the composition, and the App owns screens, recovery policy and business access.
3. The App names one exact origin among its trusted origins. Its host is the relying party ID. Only that origin's assertions are accepted, and only its pages enroll or manage passkeys: a request with a cookie that names no page is refused. Neither the request Host nor the other trusted origins count.
4. User verification is required at enrollment and sign-in. A passkey session is an ordinary session: it records no assurance level, grants no right, and is not password evidence for an OpenID freshness constraint.
5. Enrollment needs the User's own fresh session, by the rule login addresses already use ([ADR-0031](./0031-verified-login-addresses.md)), and a verified email. It creates no User and opens no session. Sessions under Impersonation or Organization representation cannot enroll or manage passkeys.
6. A credential is a row of the opt-in `passkeys` schema set ([ADR-0008](./0008-kit-schema-identity-product-compose.md)). Its credential id is unique, so it has one owner whatever the writer, and it is deleted with that User. A trigger refuses a row whose User is disabled or unverified when it is written.
7. A sign-in is admitted by the write of the credential's counter, after the assertion is verified and before the session is created. The database orders that write with a removal: a credential removed first signs in nobody. A removal that comes later leaves the session open and stops the next sign-in. The factory's session policy then refuses a disabled User as for any other sign-in.
8. Without the option, the App needs no peer, schema, route or configuration.

## Consequences

- Removing a passkey ends no session, and a password reset or a disabled account removes no passkey. An App whose recovery must exclude earlier credentials deletes them itself.
- Mounts that share a database share the User's passkeys. A relying party has no port, so mounts on one host with different ports accept the same ones. Separate databases separate them.
- Changing the host of the origin makes enrolled passkeys unusable.
- The admission point depends on the order of the extension's writes, so the composition accepts only the pinned Better Auth version.

## Alternatives rejected

- An open plugin list would let an App bypass the Kit's session and account rules.
- A lock, or a credential generation raised at each removal, would add state or sign out every device for a race that one existing write settles.
- Allowing every trusted origin would let one App's pages use another App's credentials.
- Hand-written WebAuthn duplicates a maintained library in a security-sensitive path.
