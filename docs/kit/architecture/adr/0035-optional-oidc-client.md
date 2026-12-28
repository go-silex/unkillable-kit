---
title: 'ADR-0035 — Optional OpenID client that returns a verified identity'
status: accepted
normative: true
date: 2026-12-28
axial: false
related:
  - docs/kit/architecture/adr/0001-primary-axis-packages-compose-apps.md
  - docs/kit/architecture/adr/0002-session-hmac-interim-vs-better-auth.md
  - docs/kit/architecture/adr/0015-mcp-remote-oauth-worker.md
  - packages/auth
  - 'go-silex/unkillable-kit#1042'
summary: 'Optional confidential OpenID client in @kit/auth returns a verified identity to App policy'
---

# ADR-0035 — Optional OpenID client that returns a verified identity

## Context

`@kit/auth/oidc-provider` lets an App act as an OpenID issuer, but nothing helps another Worker App consume its callback. Each App would have to compose discovery, state, nonce, PKCE and ID token checks itself. Better Auth's generic OAuth sign-in covers the protocol but also resolves Users, links accounts by email and opens sessions, which is an App decision here.

## Decision

1. The client is an optional entry of `@kit/auth`, `@kit/auth/oidc-client`. [ADR-0001](./0001-primary-axis-packages-compose-apps.md) promotes a capability with two call sites or an ADR; this record is that ADR and claims no deployed consumer.
2. `openid-client`, an optional peer, owns the protocol and its validation. The Kit owns the composition: one issuer and one callback URL, both HTTPS and compared exactly, a confidential client, authorization code with PKCE S256, ID token signature checks, and the local return destination.
3. The outcome goes to an App policy. The Kit creates no User, session, account link or grant, and returns no provider token. An App identifies a person by issuer and subject together, never by email.
4. Each attempt lives in its own sealed, host-only, HTTP-only cookie bound to the issuer, client and callback. There is no attempt table. Clearing the cookie stops an ordinary replay; the issuer's single-use authorization code stops a replay that restores it, including a concurrent one. An issuer that accepts a code twice is outside this contract.
5. An App that does not construct the client behaves as before and does not install the peer. An OpenID identity grants no MCP authority ([ADR-0015](./0015-mcp-remote-oauth-worker.md)).

## Alternatives rejected

- Better Auth's generic OAuth plugin couples protocol validation to User creation, account linking and sessions.
- A stored attempt adds a schema set and cleanup for a guarantee the authorization code already gives.
- Hand-written validation duplicates a maintained library in a security-sensitive path.
