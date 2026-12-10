# @kit/slack

Server-only Slack capability for one deployment: an Organization connects one Slack workspace, Users link their Slack identity, and the App lists channels and posts messages. With `history: true`, it can also read one bounded page of a Slack channel that installation already can use. It owns no route, page or Notification Delivery; its optional typed adapter supports a Notification Channel. See [ADR-0021](../../docs/kit/architecture/adr/0021-slack-installations-and-notification-channel.md) and its [design note](../../docs/kit/architecture/design-notes/0021-slack.md).

## Entry points

- `@kit/slack`: `createSlack(options)` and the public types. Never import it from browser code.
- `@kit/slack/schema`: `slackDrizzleSchema` and the four `slack_*` tables of the opt-in `slack` Kit schema set (`0030_slack.sql`).
- `@kit/slack/notifications`: optional typed adapter for Notification delivery composition.

## Composition

- Kit dependencies: `@kit/auth` (session and membership schema, email normalization, constant-time comparison), `@kit/db`.
- External dependency: `jose`, for OIDC signature, JWKS and claim validation. There is no Slack SDK; Web API calls go through the injected `fetch` to `https://slack.com/api/*` only, with a 10 s timeout and redirects refused.
- Example consumer: `apps/example-api` composes the optional Notification adapter and owns its guards and delivery.
- Caller rules:
  - Every call takes the Organization, User and session from the App's authenticated server context, never from the request body. `beginAuthorization` and `completeAuthorization` must run under the same Better Auth session; the App checks the admin capability before an installation or a disconnection. For installation, bind `database` to the primary D1 database containing both the Kit auth tables and the Slack tables.
  - `options.keyring` holds dedicated, non-extractable AES-256-GCM keys with `encrypt` and `decrypt` usages and distinct IDs. To rotate, make the old key `previous` and add a new `current`; envelopes sealed with `previous` keep decrypting. Reinstalling re-encrypts with `current`. A credential is never re-encrypted in the background.
  - `options.audit` receives each transition once, after its local commit or authority refusal. A throwing sink is logged as `slack.audit_failed` with the action only, and the Slack effect is never repeated.
  - Results are `SlackOutcome` values. Unexpected database errors are thrown; an error from a write that binds the credential envelope is replaced by a generic error.

## Guarantees

- The bot credential never reaches D1, audit events, outcomes or logs in plaintext. D1 holds only the envelope, bound by its AAD to the deployment, Organization, installation, workspace, generation and key ID. Only the requested scopes are recorded, provider metadata that contains the bot credential, client secret or authorization code is refused, and `providerCode` carries only Slack codes documented for the methods called (else `unknown_error`).
- `state` and `nonce` are stored as SHA-256 hashes, expire after 600 s and are claimed once, only by the session, User, Organization and purpose that opened them; a foreign presentation is refused without consuming the state. The claimed state stays until its flow ends, and an installation commits only while it remains.
- An initial installation or reinstall commits only if the bound session is still valid and the User is still an owner or admin of the active Organization. The Kit checks this in the credential write itself. Loss of authority returns `permanent/installer_authority_lost` without saving the credential or changing an existing installation. Audit receives `slack.installation_refused` with no installation ID on a refused first installation (`installationId: null`).
- Enterprise Grid, a workspace already connected to another Organization, an App other than `expectedAppId`, an expiring credential and missing scopes are refused. A refused credential is never revoked, since it may belong to the legitimate connection.
- A reinstallation keeps the installation ID and increments its generation. Every write is fenced on the generation, so an older callback or Slack answer never replaces or revokes a newer one. A first installation ends the Organization's other first-installation flows, pending or still exchanging their code, so none of them can commit afterwards, even once that installation is disconnected.
- An OIDC link requires a valid RS256 signature from Slack's JWKS, the issuer, a single audience, `azp`, time bounds, the nonce, the subject and a workspace claim equal to the installation's. The flow asks for `openid` only.
- Email matching needs `emailVerified: true`. A match is a 300 s hint, revalidated with `users.info` before each use; an outage never counts as a validation.
- `invalid_auth` suspends the installation as `disconnecting` with `auth_indeterminate` and keeps the envelope for an admin revocation. `token_revoked`, `account_inactive` and `token_expired` mark it `revoked` and drop the envelope.
- Disconnection first marks the installation `disconnecting`, which disables sends: every bot call rechecks that its generation is still active, so an attempt already under way makes no further call. It then calls `auth.revoke`. Only `revoked: true` or a proven unusable credential deletes the installation and every pending flow of the Organization; an outage or inconclusive answer keeps it `disconnecting` until an admin retries. Nothing retries on its own.
- An Organization mention is a separate channel input, not a `postMessage` field. It carries the App user id only; an extra field is refused. `mentionOnChannel` rereads that member before any Slack call, refuses an IM, a group DM, or a destination that is not explicitly a channel or a private channel the bot belongs to, then resolves an OIDC link or a verified email. A rejected OIDC link does not fall through to email. A fresh hint that `users.info` rejects is not looked up again in that attempt. A 429, a malformed body or a network failure posts nothing. Only a revalidated `U` or `W` id becomes `<@U…>`. Caller text is escaped. A text, label or link that would contain the email, including under nested percent-encoding, or a link whose percent-encoding does not decode, is refused. Direct messages and posts without a mention are unchanged.
- Slack channel history is off unless `options.history` is `true`. The installation then requests and checks `channels:history` and `groups:history`. `readChannelHistory` returns one page in `[oldest, latest)`, plus one bounded replies page per thread on that page. The success value carries message text; logs, audit events and errors do not. File results are identifiers only.
- `checkChannelAudience({ orgId, installationId, generation, slackChannelId })` checks an addressable, unshared Slack channel before an App sends. Read at most 3 membership pages and inspect at most 25 member IDs, including the installation bot. Success (`status: 'ok'`, `value.kind: 'internal_only'`) means every listed member was verified as a full member of the workspace or this installation's bot. Refusals are `guest_member`, `external_member`, `audience_too_large`, or `audience_unreadable`; transient read errors are retryable refusals and can carry `retryAfterSeconds`. The result, logs and audit do not carry member identity. No `history` option, new scopes or reinstall is required.

## Known limits

- The active-generation recheck is one read before each bot call: a disconnect that commits between that read and the request does not stop the request.
- A DM attempt whose email lookup is under way when the User's OIDC link commits may still address the email-matched Slack User; the next attempt uses the link.
- If every key that sealed a `disconnecting` envelope is lost, the Package cannot revoke it (`secret_unavailable`). An operator revokes the App in Slack, then deletes the row.
- The `openid`-only workspace claim is proven against the fake provider of the tests, not yet against a real Slack token (go-silex/unkillable-kit#419).
- `conversations.info`, `users.info` and `chat.postMessage` are separate calls. A deactivation between the identity answer and the post is not recalled.
- A member who is not in the Organization is not mentioned and the send is `identity_unavailable`; the Package has no name to fall back to.
- History does not follow a replies cursor, and does not discover a reply whose parent is outside the window. An installation granted before `history: true` must be reinstalled. A page whose provider says `has_more` without a cursor fails as `invalid_response` rather than looking complete.
- Apps opting into an internal-only audience check must require success immediately before each send attempt. `checkChannelAudience` does not post, and `postMessage` does not run it automatically. Slack does not supply an atomic membership check and send: membership and sharing can change during the check or before the post. The check covers listed members, not everyone who can discover a public channel, later join it, or receive forwarded content.

## Development

- Where to add: `src/authorize.ts`, `src/install.ts`, `src/oidc.ts`, `src/link.ts` for the flows; `src/bot.ts`, `src/identity.ts`, `src/post.ts`, `src/channels.ts`, `src/audience.ts`, `src/history.ts`, `src/disconnect.ts` for bot calls; `src/vault.ts` for the envelope.
- Test: `bun run --filter @kit/slack test`
- Typecheck: `bun run --filter @kit/slack typecheck`
