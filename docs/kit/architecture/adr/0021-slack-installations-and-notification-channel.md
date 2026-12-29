---
title: 'ADR-0021 — Installations Slack et Channel de notifications'
status: accepted
normative: true
date: 2026-10-22
amended: 2026-12-21
axial: false
related:
  - AGENTS.md
  - GLOSSARY.md
  - docs/kit/architecture/adr/0001-primary-axis-packages-compose-apps.md
  - docs/kit/architecture/adr/0003-multi-tenant-rbac-modules.md
  - docs/kit/architecture/adr/0008-kit-schema-identity-product-compose.md
  - docs/kit/architecture/adr/0012-kernel-persistence-request-context.md
  - docs/kit/architecture/adr/0018-durable-execution-ownership.md
  - docs/kit/standards/stack.md
  - docs/kit/api-contract.md
  - 'Roxabi/roxabi-boilerplate-cf#470'
  - 'Roxabi/roxabi-boilerplate-cf#481'
  - 'Roxabi/roxabi-boilerplate-cf#482'
  - 'Roxabi/roxabi-boilerplate-cf#484'
  - 'Roxabi/roxabi-boilerplate-cf#461'
  - 'Roxabi/roxabi-boilerplate-cf#462'
summary: 'Slack installations, User links and notification Channel'
supersedes_notes: >
  2026-12-13: Accès utilisateur personnel opt-in aux huddles. Amendement accepté.
  2026-12-12: Audience privée ouverte aux bots du workspace, par appel. Amendement accepté.
  2026-12-10: Contrôle atomique de l’autorité à l’installation Slack. Amendement accepté.
  2026-12-10: Vérification bornée de l’audience d’un canal Slack. Amendement accepté.
  2026-12-09: Lecture bornée de l'historique Slack, scopes history opt-in. Amendement accepté.
  2026-12-04: Composition Slack, colonnes des destinations et résolution DM alignées sur le code.
  2026-12-21: Editorial condensation; listings duplicated by current sources removed; no decision changed (go-silex/unkillable-kit#899).
---

# ADR-0021 — Installations Slack et Channel de notifications

`@kit/slack` connects one Organization to one Slack workspace, links Users and sends
notifications without copying OAuth, OIDC or credential storage into each App. The Package
hides those mechanisms behind a server interface. The App keeps its routes, access checks,
Notification types and Durable owners.

The contract requires a direct `jose` dependency, a disabled encrypted token kept when
disconnect is indeterminate, Organization destinations independent of User count, and one
complete Workflow per Delivery. The presence of `packages/slack` proves neither the provider
path nor a deployment.

## Context

One Slack app per Deployment, unlisted public distribution, confidential server OAuth v2.
One Slack installation per Organization, and one workspace per Organization. Several
Organization destinations. A direct message uses a verified email or, in priority, an
explicit OIDC link. The bot token is AES-256-GCM under a dedicated key with current and
previous identifiers. There is no Slack token rotation in V0.

Surfaces: server `@kit/slack`, `@kit/slack/schema`, and Channel
`@kit/slack/notifications`, which imports `@kit/notifications` as types only. Out of scope:
incoming webhooks, the Events API, Slack interactivity, Enterprise Grid, GovSlack, App login
through Slack, and autonomous refresh.

Bot scopes are `chat:write`, `chat:write.public`, `channels:read`, `groups:read`,
`im:write`, `users:read` and `users:read.email`. The separate OIDC flow asks `openid` only,
with no bot scope and no `incoming-webhook`. The bot must be invited to private channels;
changing channel does not require reinstall. Unlisted distribution does not bypass a
workspace that refuses non-Marketplace apps. `auth.revoke` disables the bot and removes its
memberships; it is not a full uninstall of the Slack app. `channels:history` and
`groups:history` are not in that list. They are opt-in: see Slack channel history.
Declared in [`packages/slack/src/config.ts`](../../../../packages/slack/src/config.ts).

## Decision

### Owners and invariants

- **`@kit/slack`**: state and nonce, OAuth and OIDC, the vault, links and the email cache,
  typed Slack calls, conditional installation transitions, and structured audit events.
- **`@kit/slack/schema`**: Slack tables and internal Organization-scoped foreign keys,
  composed by the App under [ADR-0012](./0012-kernel-persistence-request-context.md). No
  Slack table in `@kit/db`.
- **`@kit/slack/notifications`**: Slack bounds and rendering, and adaptation to the
  notifications `Channel` and `ChannelResult`.
- **App**: routes, guards and OpenAPI; the Notification producer and Notification creation;
  catalogs and locale; generic Organization destination configuration; persisted audit;
  bindings, secrets and migrations.
- **Delivery Workflow**: the whole execution at a stable id — preflight, render and
  resolution, the Channel attempt, native retries, and the terminal status. No retry, sleep,
  replacement publication or catch-up Cron in the Slack Package.

1. **Organization required.** Every operation carries `orgId` and the installation. No
   global registry and no ambient credential.
2. **Access, then Inbox, then external Channels.** A direct message never replaces the
   Inbox Notification. No `in_app` Delivery is produced or tracked.
3. **Credentials confined.** No token is persisted, logged, exposed by a route, or placed
   in a durable payload in plaintext. Plaintext exists only in attempt memory, during OAuth
   and the outbound HTTPS call.
4. **Identity proven.** An explicit link requires a preexisting App session, state consumed
   once, a valid OIDC signature and claims, and a workspace equal to the installation. An
   email does not replace that proof.
5. **One Durable owner.** The Workflow owns the Delivery; the adapter only classifies one
   attempt. No notification Queue or DLQ, and no `@kit/jobs` extraction in this scope.
   [ADR-0018](./0018-durable-execution-ownership.md) remains authoritative.

The browser uses App routes, never this Package or its schema. Signatures:
[`packages/slack/src/types.ts`](../../../../packages/slack/src/types.ts). Operational
guarantees already implemented: [package README](../../../../packages/slack/README.md#guarantees).

`sessionId` is read server-side from Better Auth. For a link, `userId` is that session's
User. No browser or state User id replaces that authority. The App checks session, active
Organization, membership and capability before the HTTP operation. An id alone grants no
cross-Organization authority. Requests use a 10 s timeout, fixed hosts and endpoints, and
`redirect: 'error'`. No client claim or parameter chooses a fetch URL. Persisted times are
epoch milliseconds. JWT times and `retryAfterSeconds` are seconds.

Expected failures are `SlackOutcome` values. The stable codes are `rate_limited`,
`provider_unavailable`, `network_error`, `invalid_response`, `auth_revoked`,
`auth_indeterminate`, `token_expired`, `installation_unavailable`,
`installer_authority_lost`, `destination_invalid`, `identity_unavailable`,
`payload_invalid`, `missing_scope`, `configuration_invalid`, `secret_unavailable`,
`flow_invalid`, `workspace_conflict`, `workspace_unsupported`, `identity_invalid`,
`link_authority_lost`, `link_conflict` and `provider_error`. `providerCode` is filtered to `[a-z0-9_]{1,64}` or `unknown_error`, never
provider text, a body, an email or a token. Unexpected database or programming errors stay
exceptions. `resolveUser` creates neither a Notification nor a Delivery. `postMessage` does
not choose the App User or a Notification rule. A receipt `ts` is a string, not an
idempotence proof.

For `kind: 'user'`, `postMessage` receives the current App User and resolves and revalidates
that identity immediately before `conversations.open` and the POST. A `slackUserId` from an
earlier preflight is not an authoritative address. If the identity is then unavailable, the
result is `permanent` / `identity_unavailable` and there is no POST. Otherwise the
installation bot posts to the identity just validated. `completeAuthorization` returns
`linkedSlackUserId` only for `user_link`. Construction requires a complete OAuth
configuration, exact HTTPS redirect URIs and a valid keyring. The App never serializes those
options into its errors. There is no exported `getToken` and no generic `call(method, args)`.

### Slack mention

The Package can name one User inside a post to an Organization destination. The example App
does not use it. The Channel receives the stable App User reference, reread in the attempt,
never a Slack id or a checkpoint as the address.

In the same attempt an explicit OIDC link wins over the workspace's verified email. Both
mention branches call `users.info`. A direct message calls it only for an email hint. A
disabled account or a rejected identity is not mentioned. A 429 or a transient failure stays
`retryable`, with no POST. Only an absent or permanently rejected identity falls back to the
escaped name, never the email. The email enters neither the post, the fallback, the blocks,
the labels, the log nor the audit. Only a revalidated id becomes `<@U…>`. Untrusted text is
escaped. Mass and group mentions, with or without a label, are never emitted. The mention
reveals the Slack identity to readers of the Slack channel, including guests and Slack
Connect members. Audit records the mention and the generation, never the email.

### Slack channel history

Accepted 2026-12-09. `readChannelHistory` reads one page of a Slack channel accepted by
`checkChannel`, in `[oldest, latest)`: `oldest` included, `latest` excluded.
`conversations.history` is called with `inclusive=true`, then any message with `ts < oldest`
or `ts >= latest` is dropped. The page is 100 messages by default and 200 at most. The next
cursor is sealed to the Deployment, the Organization, the installation and the generation. A
cursor from another installation, or a list cursor, is not sent to Slack.

For each message on that page with a positive `reply_count`, one `conversations.replies` call
of the same size returns thread replies inside the window. The replies cursor is not
followed. A reply whose parent is outside the window is not discovered.

The output carries timestamp, thread, subtype, Slack author, text, reply count and file
identifiers, never file content or the provider body. Metadata carries only a type and an
opaque id. `postMessage` accepts optional metadata: `eventType` matching
`[A-Za-z0-9_-]{1,64}` and `id` matching `[A-Za-z0-9_-]{1,128}`. The body sent is
`{ event_type, event_payload: { id } }`. No other field.

`channels:history` and `groups:history` are requested and required only when `history: true`.
Otherwise the read returns `permanent` / `missing_scope` with no call. An earlier Slack
installation must be reinstalled. `missing_scope` and `not_in_channel` stay permanent. A 429
stays `retryable` with `Retry-After`. Text enters neither logs, errors nor audit. There is
no cross-Organization read: the installation is reloaded by Organization, id and generation.
The token stays in the vault. The Events API, edits, deletes and file downloads stay out of
scope. Implementation: [`packages/slack/src/history.ts`](../../../../packages/slack/src/history.ts).

### Slack channel audience

For an internal send, the App calls `checkChannelAudience` in the attempt with the same
Organization, installation generation and Slack channel. Only `internal_only` may continue.
`postMessage` does not start the check. No new scope and no reinstall: `channels:read`,
`groups:read` and `users:read` suffice.

A shared Slack channel, or one being shared, is `external_member`. At most three
`conversations.members` pages and 25 `users.info` calls, with no cache. A remaining cursor,
or more than 25 members, is `audience_too_large`. A guest is `guest_member`. A member of
another workspace is `external_member`. An incomplete or failed read is `audience_unreadable`.
A 429 stays retryable. `missing_scope` and `not_in_channel` are permanent. No member
identity leaves the Package.

By default only full members and the installation bot are admitted. Amendment 2026-12-12:
`{ audiencePolicy: 'private_workspace_bots' }` as the second argument lets managers choose
the apps of a private Slack channel. An unknown value is refused with no call. A public
Slack channel is `audience_unreadable`, even with no other bot. Other accounts must be
marked bots of the installation workspace. Deleted, guest and external accounts are refused.
This does not prove the bot's operator or where it processes data. A field of the same name
on the input is not read. The verdict covers listed members, not every possible reader of a
public Slack channel. The read and the send are not atomic. The App does not keep the verdict
between attempts.

### Personal huddle access

Accepted 2026-12-13. `@kit/slack/huddles` is server-only and opt-in. It changes neither bot
nor OIDC scopes and adds no Kit migration. The App owns the session, the expiring one-use
OAuth state, consents, storage and destination rights. The Package exchanges the code on the
fixed Slack origin, checks the app, team, identity and user scopes, and returns only an
encrypted token bound to the Deployment, the Organization, the installation and its
generation, the workspace, the User, the Slack User, membership and consent. Revocation
touches only that token.

User scopes are `files:read`, plus `read` and `history` for `im`, `mpim`, `channels` and
`groups`. The App checks the active grant before each discovery or reread call. A concurrent
revocation does not recall a call already sent. Bounded discovery returns references. A
reread requires the exact canvas, its linked transcript, the conversation, and complete
provider proof of presence, or else proof of a finished huddle linked to that canvas. Absent
or ambiguous proof yields no document. Ordinary message text does not leave the Package.
These flows are tested against a simulated provider, not an attested live account. Call
sequence: [package README](../../../../packages/slack/README.md#personal-huddle-access).

### Notification Channel

The shared contract stays a `send` returning `sent`, `retryable` with optional
`retryAfterSeconds`, or `permanent`. No Slack field is imposed on the notifications core.
Every import of `@kit/notifications` is `import type`. The adapter uses the `orgId` of the
same input as the installation, imposes rendering, and returns the three shared results.
`deliveryId` correlates. It does not deduplicate at Slack. `sent` means the transport
accepted the POST, not that the User read it. An invalid render is no POST and `permanent` /
`payload_invalid`. The App renderer and its catalog own the content.

The Workflow receives the stable Delivery reference
`{ orgId, kind: 'user' | 'organization', id }`, not the large input and not a token. **In
the callback of every attempt of the send step, including a native retry**, the App rereads
the current User, email, `emailVerified`, access and rules, then calls the Channel. Slack
resolves and revalidates the identity on that same path, immediately before a direct
message. An address, permission or email result from an older step or checkpoint cannot be
reused to send. A persistence resume after a successful send step must not rebuild or
re-emit that successful effect. Direct-message resolution is [below](#email-et-unlink).
Adapter inputs: [`packages/slack/src/notifications.ts`](../../../../packages/slack/src/notifications.ts).

### Schema and lifecycle

The four tables are Slack installations, User links, email hints and OAuth transactions.
Columns, checks and indexes: [`packages/db/kit-schema/0030_slack.sql`](../../../../packages/db/kit-schema/0030_slack.sql),
applied by [`apps/example-api/migrations/0030_slack.sql`](../../../../apps/example-api/migrations/0030_slack.sql).
No email, OIDC token or plaintext credential column. No foreign key to User, membership, a
Product source or a notifications table. The App composes the schema, applies the SQL
through the catalog under [ADR-0008](./0008-kit-schema-identity-product-compose.md) and
[ADR-0012](./0012-kernel-persistence-request-context.md), and purges Slack data on the User
and Organization lifecycle. Expired OAuth transactions are inert. Cleaning them wakes no
execution.

`team_id` uniqueness holds in this Deployment's database, not across independent
Deployments. `revoked` and `disconnecting` still reserve their workspace until disconnect
completes.

`@kit/notifications/schema` owns `kit_notification_destinations`. Slack has no second table.
For `channel='slack'`, `external_id` is
`JSON.stringify(['slack', installationId, slackChannelId])`: a deterministic tuple, with no
credential and no generation. The current generation is resolved on each attempt. One row is
one address and one selector (type, category or `*`), unique on `(org_id, channel, external_id)`.
Several distinct destinations are allowed. Several subscriptions of the same address are not.
Changing the selector replaces that address's selector and keeps its identity. Changing the
Slack channel or the installation is delete plus create, not a redirect of an old Delivery.
On the attempt, reload the reference still configured and its current installation. A
destination pointing at a deleted installation is `unavailable`, then `skipped`, never
revived by a connection with a new id. Historical Deliveries stay with notifications. There
is no foreign-key cycle between notifications and Slack.

Lifecycle, fenced on `(orgId, id, generation)`:

- First accepted installation: new id, generation 1, encrypted token, `active`. Organization
  and workspace uniqueness apply at commit.
- Reinstall of the same workspace in the same Organization: same id, generation incremented,
  new token, ciphertext and AAD, `active`. Email caches and pending transactions are
  invalidated. OIDC links of the same workspace may remain.
- Proven `token_revoked`, a permanently inactive account or workspace, or an expired token:
  compare-and-swap from `active` to `revoked`, with reason `token_revoked`,
  `account_inactive` or `token_expired`. Only the first proves a remote revocation. The
  unusable credential is dropped. There is no refresh. A response for an older generation
  never modifies the newer one.
- Ambiguous `invalid_auth` on any bot call: compare-and-swap from `active` to
  `disconnecting`, reason `auth_indeterminate`, without changing the generation or the AAD
  and without deleting the ciphertext. The credential is suspended locally and kept for
  revocation only. No send and no autonomous retry. An admin revocation remains possible
  after an IP correction. This is not proof of a Slack revocation.
- Disconnect requested: compare-and-swap to `disconnecting`, reason `revocation_requested`,
  without changing the generation bound to the AAD. No new send. The ciphertext is kept for
  revocation only. Reinstall is refused until disconnect completes.
- Revocation confirmed: delete the token and the connection, and the internal links, caches
  and transactions. Notification history is kept and workspace uniqueness is released. A
  finished admin retry never targets a new connection.

Changing workspace requires disconnect, then a new installation id. No old Slack user id or
Slack channel is reinterpreted in the other workspace. Admin actions carry the expected id
and generation. State names stay, but `revoked` is a local disabled state. The DTO and UI
must use `statusReason` and must not claim a remote revocation for an inactive account or an
expiry. `disconnecting` with `auth_indeterminate` is shown as a suspended connection,
authentication indeterminate, token kept for revocation, with an admin correction and
revocation retry — not as revoked at Slack. No hidden state and no automatic reactivation.

### OAuth, authority and PKCE

State is 32 CSPRNG bytes, base64url, TTL 600 s. Store its SHA-256 with purpose,
Organization, User and a hash of the Better Auth `session.id`. Consume it atomically once,
including a user refusal. Only one concurrent callback can succeed. No reusable signed state
and no client authority. `SessionPort` supplies the server-read Better Auth `sessionId`,
never a hash of a refreshable cookie.

Fixed endpoints: `https://slack.com/oauth/v2/authorize`, then
`POST https://slack.com/api/oauth.v2.access` with `client_secret_basic` and a
form-urlencoded body. The same HTTPS redirect URI at both steps. No secret in the SPA.
Require a successful HTTP response, `ok`, a valid shape, bot `token_type`, a non-empty
token, the expected `app_id`, `team.id` and the required scopes. Refuse every Grid install:
`is_enterprise_install` must be `false` and `enterprise` explicitly `null`. Refuse any
`expires_in` or `refresh_token`. Workspace uniqueness decides between Organizations without
exposing the other. Never revoke a refused token: it may belong to the legitimate
connection. After the state is consumed, start a new flow. Do not replay.

The App keeps its HTTP guards. On the initial write or a reinstall, the Kit checks, in that
write, that the session bound to the active User is neither revoked nor expired according to
the primary D1, that its
credential generation is current, and that the User is still `owner` or `admin` of the
active Organization. Kit and Slack tables share the primary D1. There is no extra D1 round
trip. Loss of authority is `permanent` / `installer_authority_lost`, without persisting or
revoking the credential and without changing an existing installation. Emit
`slack.installation_refused` once after the refusal: the bound User, the Organization, the
installation (`null` on a first attempt) and `{ reason: 'installer_authority_lost' }`. No
session id in the audit.

PKCE is not enabled in V0. The chosen mode is a confidential Worker client, an HTTPS
redirect and a server secret. Slack's documented PKCE mode marks the app as a public client,
is irreversible without support, and constrains redirects and rotation. A documented
`code_verifier` parameter does not prove a confidential S256 mode without that activation.
State and nonce stay mandatory. No silent downgrade and no refresh. Any future activation
must prove the exact Slack mode before the contract changes.

### OIDC link

A preexisting App session, the User's own identity, and `purpose='user_link'`. State and
nonce are independent 32-byte values, TTL 600 s. The transaction is bound to session, User,
Organization, installation, generation and workspace. Authorize at
`https://slack.com/openid/connect/authorize` with `response_type=code`, `scope=openid`, a
`team` hint of the installation, and a distinct redirect URI. Callback mode is query,
matching current Slack discovery, with `SameSite=Lax`. The server exchanges at
`POST https://slack.com/api/openid.connect.token`, `grant_type=authorization_code`, an
authenticated client, and the same redirect URI. Accept only the `id_token` of that direct
response, never a JWT from the browser, an event, or a client-designated cache. The user
OIDC token is not the bot token. No OIDC token is kept after validation. No App account or
session is created. Email, name and avatar do not determine identity.

Before any write, with `jose`, RS256 only, JWKS fixed at
`https://slack.com/openid/connect/keys`:

- Reject a malformed JWT, `none`, HS256, any other algorithm, an unverifiable key, and an
  unsupported critical extension. `jku`, `x5u` and the token issuer drive no fetch.
- `iss` is the string `https://slack.com` exactly. No suffix match and no normalization.
- `aud` is the string `clientId`, or an array containing only that one expected audience.
  No extra unapproved audience. A present `azp` must be a string equal to the client.
  `jwtVerify` alone does not refuse every extra audience.
- `exp` and `iat` are required finite integer NumericDate seconds, with `exp > iat`.
  Tolerance is 60 s: not expired, `iat` at most `now + 60`, `iat` at least `now − 660`, and
  `iat` at least `transaction.createdAt / 1000 − 60`. Check `nbf` when present.
- `nonce` is a required string whose hash equals the nonce sent, compared in constant time,
  with state bound and consumed once. A valid signature without the correct nonce is a
  refusal.
- `sub` is non-empty ASCII, at most 255 characters. Identity is `(issuer, teamId, sub)`.
  Slack documents `sub` as the User id, so `slackUserId` takes that validated value. No
  email or extra-claim fallback if `sub` is missing. Do not require equality with another
  claim whose Slack examples diverge.
- `https://slack.com/team_id` is a non-empty string, exactly the workspace of the
  installation and of the transaction. State and generation are reloaded at commit. The
  `team` hint is not proof.
- No `max_age` or `acr` is requested. A present `auth_time` must be a valid number. If
  `at_hash` is present, check the base64url left half of SHA-256 over the access token of
  this response. `jwtVerify` does not do that.

Configure `jwtVerify` with issuer, audience, `algorithms: ['RS256']`, required claims, the
current date and the tolerance. The Package adds nonce, workspace, multi-audience,
transaction-bound `iat` and `at_hash`, and validates the claim schema before any business
use. JWKS is fetched through the injected `fetch` at the fixed URL, redirects refused, cache
at most 10 minutes, cooldown 30 s, timeout 5 s. The cache holds no credential and is not a
Durable owner. No verifiable key means no link. No `decodeJwt` fallback and no signature
disable.

TLS does not remove validation. OIDC Core allows, only for an ID token received directly
from the token endpoint, using the server's TLS validation instead of the signature. Claims,
audience, time, nonce, subject, workspace and session stay mandatory. This ADR does not use
that exception: signature and claims are both checked.

A real test token obtained with `openid` alone and carrying the required workspace claim is
still required. Slack examples also use `profile email` and do not guarantee this minimal
set. If it is missing, fail closed. Do not widen scopes or infer the workspace from the hint
without an explicit contract change. Checks beyond `jwtVerify`:
[`packages/slack/src/oidc.ts`](../../../../packages/slack/src/oidc.ts).

#### Exclusive links (opt-in)

The exchange with Slack leaves time for a session to end, a member to leave or another link to
commit, so a check before it proves nothing at the write. An App may set `exclusiveUserLinks`.
One conditional `INSERT` then requires the current installation, the claimed and unexpired
transaction, a valid session of a member of the active Organization, the App's optional SQL
`guard`, and no link in that installation for either the User or the Slack account. The database
clock judges expiry when the statement runs. The email
hint is deleted in the same batch, only after a written link. A refusal is `permanent`:
`installation_unavailable`, `flow_invalid`, `link_authority_lost` or `link_conflict`. It
replaces nothing and is not audited. D1 runs these writes one at a time, so the condition needs
no lock, unique index or migration. The default stays replacement, with uniqueness per
installation and User only.

## Email et unlink

An OIDC link wins even when the emails differ. A failed direct message never falls back to
email toward another person. Unlink and link again explicitly. Without a link, the App
supplies the persisted User after its guards: `emailVerified === true`, a non-empty email,
and the current `trim().toLowerCase()` normalization of `@kit/auth`, with no alias, Gmail or
domain heuristic.

`users.lookupByEmail` uses the installation bot. Check `user.id`, the expected `team_id`,
`deleted: false`, `is_bot: false`, `is_app_user: false`, and `profile.email` normalized
equal to the current verified App email. An absent or incomplete response authorizes no
direct message. `users_not_found`, which also covers a disabled User, is `unmapped`, then
`skipped` at preflight. That absence is not a provider failure. Network failure and 429 stay
`retryable`. A lookup outage is not a refusal and is not treated as validation.

The cache is a positive hint only, keyed by installation, Organization, User, generation and
the SHA-256 of `(orgId, installationId, userId, normalized email)`. TTL is 5 minutes maximum
from `resolved_at`. A future or expired date is invalid. The fingerprint is personal data
and does not observe an email change on the Slack side. Even a fresh hint cannot authorize a
POST without a current provider revalidation. An App email change, loss of verification, or
a reinstall invalidates the hint. There is no durable negative cache.

Before every email direct message, `postMessage` reloads the link and cache of its
installation and revalidates the hint with `users.info` for the cached Slack user id:
expected id, workspace, active human, and `profile.email` normalized equal to the current
verified App email. The already required `users:read` and `users:read.email` scopes cover
that read. If the cache is absent or expired, the identity is absent or inactive, the email
changed or is missing, or the team mismatches, invalidate the hint and do at most one fresh
email lookup before any POST. Only a fully validated current identity may receive the direct
message. A revalidation outage or 429 is `retryable`, never validation by default and never
a fallback triggered by the failure.

If App email `e` moves from Slack user `S1` to `S2`, `users.info` on `S1` revealing `S1`'s
new email forbids a POST to `S1`, even if that account is active and would accept the
message. The current lookup may supply `S2`. The five minutes are not a window that
authorizes a stale identity. They only bound reuse of the hint, and every reuse is
revalidated. A provider race between that last read and the POST is not atomic. No instant
cross-service guarantee is claimed.

After an identity error on the POST, invalidate the hint with no second POST and no relookup
or resend loop in that attempt. Only a new Workflow attempt may reread every access check
and resolve again. Neither a 429 nor a 5xx alone invalidates an identity. An explicit OIDC
link never switches to email. Those emails may differ on purpose.

Unlink deletes the explicit link and the current User's cache. Email matching is then
possible again. No `auth.revoke` of the bot. Audit `slack.user_unlinked`. This is not a
Slack opt-out. The UI says that unlinking resumes automatic email matching. Turning the
Channel off uses a Notification rule, under locks. By default, uniqueness is per
installation and User only, with no implied inverse uniqueness on the Slack user id; see
[exclusive links](#exclusive-links-opt-in). `emailVerified` is the
proof the App produced. Current admin creation may pre-validate a User. This contract does
not claim to prove mailbox possession universally and does not redo auth.

If the direct message has no Slack identity, the App passes the reread User and the current
generation to the Channel. `postMessage` resolves the identity before the direct message. If
it is not found, the App translates `permanent` / `identity_unavailable` into `skipped`.

### Credential vault

AES-256-GCM, a dedicated CSPRNG key, imported non-extractable for encrypt and decrypt.
Current and previous ids are distinct. No derivation from `client_secret` or
`BETTER_AUTH_SECRET`. The App maps Worker secrets onto the keyring. The Package reads no
global binding.

The IV is 12 fresh CSPRNG bytes on every encryption, re-encryption and reinstall. The tag is
128 bits. No IV is derived from a timestamp or `orgId`. Additional authenticated data is the
UTF-8 of `JSON.stringify(['@kit/slack', 1, 'bot-token', deploymentId, orgId, installationId, teamId, generation, kid])`,
in that order, rebuilt from the expected coordinates, not from the blob alone. A copy to
another Organization, installation, team, generation or Deployment fails. `kid` selects one
exact key, not a try-all. Invalid version, algorithm, `kid`, IV, tag or AAD is `permanent` /
`secret_unavailable`, with no send and a redacted diagnostic. It is not a supposed Slack
revocation.

Write with the current key. Read with the previous. The previous key is removed only after
compare-and-swap re-encryption or reconnection of the rows, and after required backups are
accounted for. Finish that pass before the next rotation. No extra Cron, rotation engine or
catch-up. Vault rotation is not Slack token rotation. Loss of the keys means reinstall.
AES-GCM does not protect a compromised Worker that holds the secrets, or a complete rollback
of still-valid data. No plaintext in a process cache, a durable payload, a URL, an
exception, a fetch cause or trace, audit or the UI. Only non-extractable keys may be reused
across calls. No mutable multi-Organization token cache. Envelope:
[`packages/slack/src/vault.ts`](../../../../packages/slack/src/vault.ts).

### Attempt classification

HTTP status and a Slack body `ok: false` are checked separately. An unknown infrastructure
exception is never turned into a permanent error by guessing from its message. Which
provider codes stay retryable for the attempt is the classification below. The sets are in
[`packages/slack/src/failures.ts`](../../../../packages/slack/src/failures.ts).

- HTTP 2xx, JSON `ok: true`, and valid `channel` and `ts`: success receipt, then `sent`.
  HTTP 200 alone is not enough. An invalid 2xx or a missing receipt is `retryable` /
  `invalid_response`, never `sent`.
- HTTP 429 or `ok: false` with `error: 'ratelimited'`: `retryable` / `rate_limited`. Do not
  invalidate an identity or a destination.
- 5xx, 408, network, timeout, `service_unavailable`, `internal_error` or `fatal_error`:
  `retryable`. The remote effect may be ambiguous, and the next POST may duplicate.
- `channel_not_found`, `is_archived`, `not_in_channel`, `restricted_action`,
  `no_permission`, or an invalid User: `permanent` / `destination_invalid`. The Delivery is
  `failed`, with a destination diagnostic. No global revocation and no automatic join.
  Email invalidation follows only the contract above.
- `missing_scope`: `permanent` / `missing_scope`. Configuration or reinstall, not a
  revocation.
- `invalid_blocks`, `invalid_arguments`, `no_text`, or a locally invalid render:
  `permanent` / `payload_invalid`. Zero network if the rejection is local. Do not retry the
  same malformed payload.
- Any other 4xx or unknown code: `permanent` / `provider_error`, filtered code or
  `unknown_error`, with a visible diagnostic. No infinite loop and no silent `skipped`.

Authentication outcomes:

- `invalid_auth` on any bot call: `permanent` / `auth_indeterminate` for the attempt.
  Compare-and-swap that generation from `active` to `disconnecting`, reason
  `auth_indeterminate`. The ciphertext is kept and disabled for admin revocation only. Audit
  `slack.auth_disabled` once. Later Deliveries are `skipped` at preflight. An IP restriction
  can leave this token valid elsewhere: do not delete it and do not claim a remote
  revocation. An OIDC error is not the bot's state.
- `token_revoked` and `account_inactive`: `permanent` / `auth_revoked`. Compare-and-swap
  from `active` to `revoked` with the exact reason, and drop the unusable credential.
  `token_revoked` may emit `slack.revoked`. Inactivity emits `slack.auth_disabled`, not a
  false proof of remote revocation. Later Deliveries are `skipped`.
- `token_expired`: `permanent` / `token_expired`, local disable to `revoked`, reason
  `token_expired`, audit `slack.auth_disabled`. No refresh and no claim of remote
  revocation.

### `Retry-After` et Workflow

The adapter does not sleep, does not call `send` again, does not choose the retry count, and
does not publish a replacement execution. It does not truncate a valid hint. The complete
Delivery Workflow is the only Durable owner, with its native steps, checkpoints, retries and
sleeps.

`Retry-After` is strict decimal digits, a safe integer of at least 0. `0` becomes 1 s.
Absent or invalid is omitted. The value is never clamped. Slack has not established a 24 h
ceiling on the hint. A valid `Retry-After` is a minimum, never clamped toward an earlier
attempt. If the owner bounds its waits at 24 h and receives `retryAfterSeconds` greater than
86400, it finishes `failed` with diagnostic `retry_after_exceeds_budget`, with no further
send, no return to admission, and no chain of instances to bypass the budget.

Slack limits by method, workspace and app. `chat.postMessage` is generally one message per
second per Slack channel. `Retry-After` affects that method and workspace, not every
workspace. This Package promises no global durable one-per-second scheduler. 429s remain
authoritative.

The successful receipt and the D1 finalization are distinct Workflow steps. A finalization
failure must not replay a POST already checkpointed. If Slack accepted and the attempt then
lost its response or checkpoint, a duplicate remains possible. No public deduplication
argument is documented for `chat.postMessage`. `deliveryId` and `ts` do not give
exactly-once. The Workflow's stable id removes a double admission of the same Delivery, not
the ambiguity of a provider effect already accepted without persisted proof.

### Admin disconnect

After the local move to `disconnecting`:

- `auth.revoke` with `ok: true` and `revoked: true`: confirmation, delete the token and the
  connection, and audit the completed disconnect.
- Token already revoked, or account or workspace permanently inactive: idempotent local end.
  No reactivation and no retry of an unusable credential.
- 429, network, timeout or 5xx: keep the token encrypted and disabled, for revocation only.
  Return failure, show `disconnecting`, and wait for an explicit admin retry. No autonomous
  retry.
- `invalid_auth` or an inconclusive response: do not announce a remote revocation. An IP
  restriction is possible. Keep `disconnecting`, reason `auth_indeterminate` when that code
  is observed, ciphertext disabled, and a bounded diagnostic for admin correction and retry.
  The same retention applies to every bot call, not only `auth.revoke`.

Decrypting a `disconnecting` installation is allowed only for that revocation, never to
post. An HTTP retry after local deletion cannot target a new connection id. No local erase
is presented as a remote revocation during an indeterminate outage.

### Block Kit

The fixed subset is `section`, `header`, textual `context` and `divider`. No `unknown[]`
passthrough, no image or file, and no Slack interactivity, modal or approval button. The
link leads to the App and its guards. Any other type or property is a local
`payload_invalid`. Schema: [`packages/slack/src/blocks.ts`](../../../../packages/slack/src/blocks.ts).

Bounds are counted in final escaped UTF-16 units, with no cut surrogate pair and no JSON
truncation. Message `text` is 1 to 4 000: the Kit bound. Slack recommends 4 000 and
truncates past 40 000, which is not a universal Block Kit limit. At most 50 blocks, the last
reserved for the link, so content is at most 49 blocks plus the link. `section.text` is 1 to
3 000, and a section needs text or valid fields. `section.fields`, when present, is 1 to 10,
each 1 to 2 000. `header.text` is `plain_text` only, 1 to 150. `context.elements` is 1 to 10
texts, each 1 to 3 000. `block_id`, when present, is non-empty, at most 255, unique in the
message, and carries no secret or authority. Do not import the RTM 16 KiB limit into HTTP.
Empty or malformed structures after normalization are rejected. Do not trust Slack
truncation.

The App renders in its default locale at the attempt, from its catalog. No business or
localized text lives in the Package. The link is separate: an absolute HTTPS href on an
allowlisted App origin, with no credentials and no capability or token query, and a catalog
label. Reserve the mrkdwn link, the separator and the ellipsis before truncation. Add the
fallback and the last section even when there are no other blocks. A link too long for a
3 000-character section is an error, never a cut URL and never a dropped link. Remove an
incomplete terminal Slack token before the ellipsis or the link. `escapeSlackText` escapes
`&`, `<` and `>` of untrusted values before mrkdwn interpolation. Send `verbatim: true`,
`parse: 'none'`, `unfurl_links: false` and `unfurl_media: false`. Those flags alone do not
neutralize a raw mass mention. Render:
[`packages/slack/src/notifications.ts`](../../../../packages/slack/src/notifications.ts).

### Organization destinations

Shared collective rules, including that `tasks.assigned` never opts in, are in
[ADR-0019](./0019-notifications-rules-inbox-and-delivery.md). Slack adds the following.

A direct message uses server User ids after the object ACL at emission. The Organization is
active. Membership and Module are effective. The Inbox is always created, then external
Channels are resolved. The address follows the rules. An Organization destination fans out
independently, once per emission and target, even when zero Users are admissible. No fake
User and no Inbox. The Notification type declares Slack and `organizationDestinations: true`.
The destination and selector are present, the Organization is active, and the Module is
available and activated.

The most specific Deployment ceiling wins: type, then category, then `*`. A locked-off Slack
rule forbids the collective send. An unlocked off is a User default, not a veto of the
collective opt-in. Locked-on creates neither a destination, an opt-in, nor Module access.
Organization and User rules do not govern this collective target. Do not pick an author, an
admin or a first User in order to apply that person's preferences. Direct messages follow
the three notification rule levels.

On the attempt, reload the destination, installation, status and generation, the type,
opt-in and Channel, the selector, the Module and the current ceiling. A prohibition observed
at the last recheck is `skipped`. A D1 transaction does not cancel a POST already accepted.

The Notification producer supplies only authorized User ids and the source, never a
destination. Fan-out is not an effect of the first Inbox and is deduplicated when the
emission is replayed. `actorId`, only when supplied, excludes that User, never the
collective. For `flows.approval_requested` there is no `actorId`: the owner who starts a
solo run is not excluded implicitly.

Opt-in is a collective disclosure. Guests and Slack Connect members can read, with no App
membership and no per-reader Slack ACL. `tasks.assigned` is never eligible, including
through a category or `*`. `flows.approval_requested` is eligible with minimal content,
without arguments, tools, prompts, receipts or secrets. The click requires an App session
and authorization. At read and send, membership and Module are current. The object ACL is
not reread. The snapshot authorized at emission may stay visible and be sent after that ACL
is lost, with a 404 on click. Slack does not add that check implicitly.

### Routes, guards and audit

App routes live under `/api/orgs/{orgId}/slack`, with `createRoute`, strict schemas and
OpenAPI. Lists are `{ items, nextCursor, requestId }`. Other JSON includes `requestId`.
Callbacks are 303. Kit errors: 400 validation, 401 missing session, 403 credential or
capability, 404 out of scope, 409 workspace or generation conflict, 500 scrubbed
infrastructure. No new public endpoint for emission, login or replay. Shapes:
[`apps/example-api/src/routes/slack.schemas.ts`](../../../../apps/example-api/src/routes/slack.schemas.ts).

Organization destinations use only the generic notification-destination routes, with
session, Organization, `manage_notifications`, and Origin on mutations. There is no second
Slack destinations route and no Slack PATCH. Creation decodes and validates `externalId`,
requires the active installation of that Organization, and calls `checkChannel`. Type opt-in
and the ceiling are checked on the server. A duplicate `(orgId, channel, externalId)` is
409. A foreign resource is 404. History is kept. Generic shapes:
[`apps/example-api/src/routes/notification-destinations.ts`](../../../../apps/example-api/src/routes/notification-destinations.ts).

The Slack check uses the bot of the same installation through `conversations.info`. It
refuses an archived Slack channel, an IM or MPIM, or a private Slack channel the bot cannot
access. A public Slack channel may use `chat:write.public` without an invitation. No Slack
channel or secret comes from an unvalidated client name or URL. Displayed availability is
derived from the installation and the local diagnostic, with no provider probe loop on every
list.

`selector` is `{ kind: 'type', value }`, `{ kind: 'category', value }` or `{ kind: 'all' }`
from the notifications core. The server proposes and accepts only available opt-in types.
Admission and recheck also filter categories and `*`, not only the screen. Persisted
destinations use a list query, limit 1 to 100, default 50, cursor at most 512, and an exact
keyset `{ createdAt, id }` descending after the Organization scope. Slack channel cursors
are opaque, validated, and contain the installation, the generation and the Slack cursor. A
stale reference is refused and never chooses a token. Relay one page of `conversations.list`
for public and private channels, archived excluded, without loading the whole list to invent
a keyset. An empty page may still have a provider next cursor. A repeated parameter is 400.
A personal link read returns source `oidc`, `email` or `none`, never the email, and requires
a real session and membership, not an admin capability and not a support bypass. Unlink
takes no client User id.

Guards to extend, not replace:

- `requireAuth` then `requireSession`, including GET. The second requires
  `authMethod === 'session'` and does not itself resolve an identity. No `sk_` on Slack
  routes in V0.
- Admin: `requireOrgContext` plus `requireOrgCapability('manage_notifications')`, minimum
  `admin`. Add that capability to `OrgCapability` and `CAPABILITY_MIN`, and to the literal
  unions in `@kit/auth/hono` and the App wrapper `middleware/org-context.ts`. Do not migrate
  only one surface.
- A cross-Organization or foreign resource is 404. An inactive Organization follows the
  existing refusal. `member` and `reader` are 403 on admin routes. `staff` does not gain
  Organization access from the Platform Role alone.
- Support `super_admin` reads only through the existing explicit opt-in and logging, and
  writes only through the existing break-glass, never a new client parameter. A callback GET
  writes. It does not receive read authority through `isSafeMethod` or `allowSuperAdmin`.
  Apply an explicit mutation policy, or require real membership with no bypass.
- A User link uses the User's own session and a real membership. No new `slack` Module. The
  Module of the Notification types remains the ceiling for emission and send, never an
  external Inbox lock.

Browser mutations use the existing Origin guard. GET callbacks use session and state, and do
not require a Slack Origin. Do not disable CSRF or widen cookies for an old `form_post`
example. Redirects and App origins come from server configuration, not from client `Host`,
`Origin` or `returnTo`. Personal data has no public cache. The callback sends
`Cache-Control: no-store` and `Referrer-Policy: no-referrer`, loads no third-party resource
before the redirect, and does not log the query `code` or `state`.

Audit actions and metadata allowlist. Extend both the actions and each App `META_ALLOW`. An
action missing from the current map does not have the expected strict allowlist. Never put a
token, ciphertext, email, state, nonce, code, JWT or provider body in metadata, an error or
the final URL.

- `slack.connected`, `slack.disconnect_requested`, `slack.disconnected`: the real admin
  User; Organization and installation in dedicated columns; `{ generation, reason? }`.
- `slack.revoked`: actor null; compare-and-swap by generation; only a proven provider
  revocation; one emission; `{ generation, reason, statusReason }`. An old response never
  targets a new connection.
- `slack.auth_disabled`: actor null; local suspension on `invalid_auth`, inactivity or
  expiry; compare-and-swap and audit once; `{ generation, reason, statusReason }`. Never a
  synonym of remote revocation.
- `slack.installation_refused`: as stated under authority at commit. No session id.
- `slack.destination_created`, `slack.destination_updated`, `slack.destination_deleted`:
  the real admin User; destination as target;
  `{ installationId, slackChannelId, selectorKind, selectorValue? }`.
- `slack.user_linked` and `slack.user_unlinked`: the session User as subject; installation
  as target; `{ installationId, subjectUserId, method }`. An email cache is not a fictional
  explicit consent.
- `slack.user_mentioned` and `slack.mention_unavailable`: the mention and the generation,
  never the email.

OAuth, OIDC, link and revocation transitions keep the App audit model as best-effort. They
do not claim an atomic Slack, D1 and audit transaction. `audit` is called after the local
transition, and its failure never repeats the Slack effect. Log the action, `requestId` and
a scrubbed error, with no exception dump that contains credentials.

Local exception: Organization destination configuration belongs to notifications, and its D1
mutation is atomic with its mandatory audit, as for admin Notification rules. Repository
ports receive the audit in `put` and `delete`. No destination write is followed by a
best-effort `appendAudit`. An effective mutation without audit cannot be committed. A no-op
creates no fictional event. The destination actions above are produced by that App
composition, not by the network callback `SlackOptions.audit`.

The audit list is `super_admin` only. The current Organization bypass is a structured
console log, not automatically an `audit_events` row. The Organization admin consults
Delivery metadata of their scope, not content, email, or another Organization.

## Alternatives rejected

An incoming webhook alone does not cover a direct message and freezes one Slack channel.
Refused. Two modes, webhook plus OAuth, have no validated need.

Slack only inside an App, or inside notifications, would repeat OAuth and the vault or
contaminate the core. A dedicated Package is kept. This ADR justifies promoting it with a
single consumer, under the rule of two consumers or an accepted ADR in
[ADR-0001](./0001-primary-axis-packages-compose-apps.md).

A Slack or Bolt SDK, or a full OIDC framework, is unnecessary for this HTTP subset and
removes neither guards, the vault, nor rules. `fetch` is enough for transport.

With no JWS library, WebCrypto could carry a homegrown protocol, but the Kit would then own
JWS parsing, `alg`, `kid`, JWKS and key handling. That risk does not disappear by deleting a
dependency line.

TLS without a signature is the narrow OIDC exception, and every claim would still be
required. Not taken, to avoid a policy that is fragile to where the JWT came from.

Direct `jose`: declare and lock the dependency, rather than relying on a transitive one.
Check Worker compatibility and the license terms of the version used. `jose` verifies JWS
and JWKS, not session, Organization, state, nonce, workspace, AAD, guards, multi-audience
or `at_hash`. None of those checks is replaced by the mere presence of a library. Documented
Worker compatibility is not a smoke run for the consumer's compatibility date. Manifest:
[`packages/slack/package.json`](../../../../packages/slack/package.json).

## Consequences

A small reusable interface still means a vault, two auth flows, dedicated tables and a key,
and a direct security dependency to maintain. Without the Events API, revocation and a
broken Slack channel are detected at send time, not in real time, and the workspace stays
reserved until disconnect. Unlink resumes email matching. It is not a fictional opt-out, and
Slack rules and locks are shown separately. A stable complete Workflow means no second owner
and no Delivery Queue. Provider ambiguity can still duplicate an accepted post that has no
persisted proof. An indeterminate disconnect means no new local send, the encrypted token
kept while revocation is unknown, and an explicit admin retry. Bounded history is one page
and one replies page per thread, with no Events API and no download.

The UI shows `active`, `revoked` and `disconnecting` with a mandatory `statusReason`.
Indeterminate authentication is distinct from a proven revocation. After an IP correction,
an admin revocation retry must not lose the token. Reconnection is only after disconnect
completes. A private Slack channel must be invited. Grid, a workspace conflict and an
expired state are refused.

### Preuves requises avant livraison

| Groupe                             | Critères observables                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OAuth/OIDC                         | State rejoué/expiré/concurrent/autre session/org/purpose refusé ; membership/capability retirée avant callback refusée. Signature/alg/kid/iss/aud/azp/exp/iat/nbf/nonce/sub/team faux/absents ; JWKS indisponible fermé. Token de test `openid` seul avec team requis. Browser JWT seul ne crée pas une liaison.                                                                                                                                                                                                                    |
| Coffre/lifecycle                   | Courante/précédente, IV neuf, mauvais tag/kid/AAD org/install/team/génération/Deployment ; aucun plaintext DB/log/audit/payload durable. Conflit workspace concurrent sans révoquer la connexion légitime ; toute Grid refusée ; réponse ancienne génération sans impact nouveau token ; `auth.revoke` en panne garde `disconnecting` sans envoi/retry autonome.                                                                                                                                                                    |
| Accès/exposition                   | CP-IDOR/CP-UNAUTH par ressource, `sk_` refusées lectures/callbacks, member/reader/staff/support/break-glass exercés ; GET callback sans bypass lecture pour écrire. Type opt-in filtré serveur, catégorie/`*` ne rend pas tasks collectif ; fan-out une fois même zéro User, Inbox sans Delivery in_app, pas d’exclusion implicite de l’initiateur flows.                                                                                                                                                                           |
| Channel/rendu                      | 429/hints valides/invalides/>86400 sans envoi prématuré ; HTTP200 `ok:false`, receipt manquante, réseau/5xx ambigu, auth CAS/audit unique, destination invalide sans révocation globale. Email absence≠panne, OIDC jamais substitué. N/N+1 pour chaque borne, 50/51 blocs, section/fields/header/context, Unicode/mentions et lien conservé ; aucun import runtime notifications.                                                                                                                                                   |
| Composition/parcours               | Exports et schéma App, migration/catalogue, runtime Worker `jose` compatible ; étapes réussies Workflow non répétées à l’échec de finalisation ; OpenAPI/enveloppes/requestId ; navigateur installation/destinations/lien/unlink/reconnect/disconnect. Revue indépendante auth/isolation/credentials et Durable owner selon `AGENTS.md`, gates applicables du dépôt sans en réduire les exigences.                                                                                                                                  |
| Identité email — finding High      | Amorcer hint frais `e→S1`, changer seulement l’email Slack de S1 et attribuer `e` à S2 sans changer App/fingerprint/génération ; S1 reste actif et son POST accepterait. Avant DM, `users.info(S1)` invalide le hint : aucun POST S1, au plus un lookup courant, seul S2 validé peut recevoir. Couvrir TTL 300000 ms/expiration, email absent, team/bot/deleted, 429/timeout sans POST et sans fallback panne ; retry natif après ancien checkpoint doit recharger User et revalider dans le step d’envoi.                          |
| Auth indéterminée — finding Medium | Injecter `invalid_auth` sur `users.info`, lookup, DM et `auth.revoke` avec token encore valide depuis IP autorisée : CAS `disconnecting/auth_indeterminate`, chiffré inchangé et lisible avec son AAD, aucun nouvel envoi/refresh/retry autonome ; audit/UI sans claim remote-revoked. Après correction IP, l’admin peut appeler `auth.revoke` avec ce même credential puis l’effacer après confirmation ; réponse tardive ancienne génération sans impact nouvelle. Comparer `token_revoked` prouvé et ses reason/audit distincts. |
| Historique                         | Fenêtre `[oldest, latest)`, page bornée, réponses de fil, refus cross-org, `missing_scope`, 429, texte absent des logs et erreurs.                                                                                                                                                                                                                                                                                                                                                                                                  |

Integration proofs remain required. Accepting this contract, or passing E0 checks, does not
prove a Slack or Workflow deployment. Replayed or foreign state, a Grid refusal, an
indeterminate disconnect, email revalidation before a direct message, `invalid_auth`
retention, and the history window stay required evidence. Package tests do not replace an
independent review of authority, isolation, credentials and the Durable owner, under
`AGENTS.md`, without lowering the repository gates.

## References

- [ADR-0001](./0001-primary-axis-packages-compose-apps.md),
  [ADR-0003](./0003-multi-tenant-rbac-modules.md),
  [ADR-0008](./0008-kit-schema-identity-product-compose.md),
  [ADR-0012](./0012-kernel-persistence-request-context.md),
  [ADR-0018](./0018-durable-execution-ownership.md),
  [ADR-0019](./0019-notifications-rules-inbox-and-delivery.md).
- [GLOSSARY](../../../../GLOSSARY.md), [Stack](../../standards/stack.md),
  [HTTP contract](../../api-contract.md),
  [review process](../../processes/dev-process.md).
- [Sign in with Slack](https://docs.slack.dev/authentication/sign-in-with-slack/),
  [openid.connect.token](https://docs.slack.dev/reference/methods/openid.connect.token/),
  [oauth.v2.access](https://docs.slack.dev/reference/methods/oauth.v2.access/),
  [discovery](https://slack.com/.well-known/openid-configuration).
- [OIDC Core §3.1.3.7](https://openid.net/specs/openid-connect-core-1_0.html#IDTokenValidation),
  [§3.1.3.8](https://openid.net/specs/openid-connect-core-1_0.html#CodeFlowTokenValidation).
- [PKCE](https://docs.slack.dev/authentication/using-pkce/),
  [auth.revoke](https://docs.slack.dev/reference/methods/auth.revoke/),
  [IP allow lists and `invalid_auth`](https://docs.slack.dev/concepts/security/#restrict-ip-addresses).
- [conversations.history](https://docs.slack.dev/reference/methods/conversations.history/),
  [conversations.replies](https://docs.slack.dev/reference/methods/conversations.replies/),
  [message metadata](https://docs.slack.dev/messaging/message-metadata/).
- [Blocks](https://docs.slack.dev/reference/block-kit/blocks/),
  [rate limits](https://docs.slack.dev/apis/web-api/rate-limits/).
