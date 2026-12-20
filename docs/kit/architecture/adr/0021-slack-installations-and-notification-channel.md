---
title: 'ADR-0021 — Slack installations and notification Channel'
status: accepted
normative: true
date: 2026-10-22
axial: false
summary: 'Slack installations, User links and notification Channel'
---

# ADR-0021 — Slack installations and notification Channel

## Context

Apps must connect an Organization to Slack and deliver notifications without copying OAuth, OIDC or credential storage. The provider can revoke a bot, hide guests in a channel, and treat a missing token outcome as ambiguous. Those cases must not leak a token, mention the wrong person, or start a second durable owner.

## Decision

`@kit/slack` is a server package: state and nonce, confidential OAuth v2, OIDC linking, an AES-256-GCM vault, typed Slack calls, and conditional installation transitions. The App owns routes, guards, notification types, destination configuration, audit persistence, bindings and migrations. `@kit/slack/notifications` adapts to the notifications Channel with type-only imports. One complete Workflow owns each Delivery ([ADR-0020](./0020-notification-delivery-ownership.md)); the adapter classifies one attempt and does not sleep, retry or enqueue.

One Slack app per Deployment, public unlisted distribution, confidential server OAuth. One installation and one workspace per Organization. Bot scopes are `chat:write`, `chat:write.public`, `channels:read`, `groups:read`, `im:write`, `users:read` and `users:read.email`. History scopes are opt-in and require reinstall. OIDC asks only for `openid`. No incoming webhooks, Events API, interactivity, Enterprise Grid, GovSlack, Slack login or token refresh. PKCE stays off in V0: Slack's documented PKCE mode marks the app as a public client. State is 32 random bytes, hashed, bound to purpose, Organization, User and session, TTL 600 seconds, consumed once. Refuse Grid installs, `expires_in` and `refresh_token`. Never revoke a token the install refused; it may belong to the legitimate connection. OIDC checks signature and claims; TLS alone is not enough. An email is not that proof.

Every call carries `orgId`. Credentials stay in the vault: dedicated key id, current and previous keyring, no Slack token rotation in V0. Plaintext exists only in attempt memory. `invalid_auth` on a bot call is `permanent/auth_indeterminate`: the generation moves `active` to `disconnecting`, and the encrypted token is kept disabled for admin revoke only. `token_revoked` and `account_inactive` discard the credential. If disconnect is indeterminate, the disabled ciphertext is kept. Losing installer authority (session still owner or admin, current credential generation) persists nothing and does not revoke the new token or change the existing installation.

A mention uses the App User id, reread in the attempt. Explicit OIDC beats a verified workspace email. Only a revalidated id becomes `<@U…>`; mass and group mentions are never emitted; email never enters the post, fallback or audit. History reads are bounded, cursor-sealed to Deployment, Organization, installation and generation, and never cross Organizations. An internal send checks channel audience in the attempt; only `internal_only` continues, and `postMessage` does not start that check. The only extra policy is `private_workspace_bots`; an unknown policy is refused without a call. The verdict is not cached across attempts. Opt-in huddle access is a separate server export: the App owns consent and storage; the package returns only an encrypted token bound to Deployment, Organization, installation generation, workspace and User.

Organization destinations live in the notifications schema, not a second Slack table. `team_id` is unique in this Deployment database. `revoked` and `disconnecting` still reserve the workspace until disconnect completes. Access still precedes Inbox; a DM never replaces it ([ADR-0019](./0019-notifications-rules-inbox-and-delivery.md)).

## Rejected alternatives

A Slack SDK or full OIDC framework. PKCE in V0. Incoming webhooks or Events API as the install path. A second destination table. Queue or cron retry inside the Slack package. Inferring a workspace from an email hint when the required OIDC claim is absent.

## Invariants

- No token in a route, log, audit or durable payload.
- One Organization, one workspace; a refused install never revokes another Organization's token.
- Mention and history never treat an email or a stale Slack id as authority.
- The adapter does not own delivery. An indeterminate auth failure disables the generation without discarding the ciphertext.
