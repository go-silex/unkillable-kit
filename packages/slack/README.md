# @kit/slack

Server-only Slack capability for one deployment: an Organization connects one Slack workspace, Users link their Slack identity, and the App lists channels and posts messages. It owns no route, page or Notification Channel. See [ADR-0021](../../docs/kit/architecture/adr/0021-slack-installations-and-notification-channel.md) and its [design note](../../docs/kit/architecture/design-notes/0021-slack.md).

## Entry points

- `@kit/slack`: `createSlack(options)` and the public types. Never import it from browser code.
- `@kit/slack/schema`: `slackDrizzleSchema` and the four `slack_*` tables of the opt-in `slack` Kit schema set (`0030_slack.sql`).

## Composition

- Kit dependencies: `@kit/auth` (email normalization, constant-time comparison), `@kit/db`.
- External dependency: `jose`, for OIDC signature, JWKS and claim validation. There is no Slack SDK; Web API calls go through the injected `fetch` to `https://slack.com/api/*` only, with a 10 s timeout and redirects refused.
- Known consumers: none yet. The Notification Channel `@kit/slack/notifications` and the Example App wiring come with go-silex/unkillable-kit#419.
- Caller rules:
  - Every call takes the Organization, User and session from the App's authenticated server context, never from the request body. `beginAuthorization` and `completeAuthorization` must run under the same Better Auth session; the App checks the admin capability before an installation or a disconnection.
  - `options.keyring` holds dedicated, non-extractable AES-256-GCM keys with `encrypt` and `decrypt` usages and distinct IDs. To rotate, make the old key `previous` and add a new `current`; envelopes sealed with `previous` keep decrypting. Reinstalling re-encrypts with `current`. A credential is never re-encrypted in the background.
  - `options.audit` receives each transition once, after its local commit. A throwing sink is logged as `slack.audit_failed` with the action only, and the Slack effect is never repeated.
  - Results are `SlackOutcome` values. Unexpected database errors are thrown; an error from a write that binds the credential envelope is replaced by a generic error.

## Guarantees

- The bot credential never reaches D1, audit events, outcomes or logs in plaintext. D1 holds only the envelope, bound by its AAD to the deployment, Organization, installation, workspace, generation and key ID. Only the requested scopes are recorded, provider metadata that contains the bot credential, client secret or authorization code is refused, and `providerCode` carries only Slack codes documented for the methods called (else `unknown_error`).
- `state` and `nonce` are stored as SHA-256 hashes, expire after 600 s and are claimed once, only by the session, User, Organization and purpose that opened them; a foreign presentation is refused without consuming the state. The claimed state stays until its flow ends, and an installation commits only while it remains.
- Enterprise Grid, a workspace already connected to another Organization, an App other than `expectedAppId`, an expiring credential and missing scopes are refused. A refused credential is never revoked, since it may belong to the legitimate connection.
- A reinstallation keeps the installation ID and increments its generation. Every write is fenced on the generation, so an older callback or Slack answer never replaces or revokes a newer one. A first installation ends the Organization's other first-installation flows, pending or still exchanging their code, so none of them can commit afterwards, even once that installation is disconnected.
- An OIDC link requires a valid RS256 signature from Slack's JWKS, the issuer, a single audience, `azp`, time bounds, the nonce, the subject and a workspace claim equal to the installation's. The flow asks for `openid` only.
- Email matching needs `emailVerified: true`. A match is a 300 s hint, revalidated with `users.info` before each use; an outage never counts as a validation.
- `invalid_auth` suspends the installation as `disconnecting` with `auth_indeterminate` and keeps the envelope for an admin revocation. `token_revoked`, `account_inactive` and `token_expired` mark it `revoked` and drop the envelope.
- Disconnection first marks the installation `disconnecting`, which disables sends: every bot call rechecks that its generation is still active, so an attempt already under way makes no further call. It then calls `auth.revoke`. Only `revoked: true` or a proven unusable credential deletes the installation and every pending flow of the Organization; an outage or inconclusive answer keeps it `disconnecting` until an admin retries. Nothing retries on its own.
- A channel post may name an App User. Resolution in that attempt is the OIDC link, otherwise a
  verified email, then `users.info` before any mention. The link is read again after that
  call. An email resolution is dropped if any link is present afterwards, even to the same
  Slack id, and a changed OIDC binding is not mentioned. Only a revalidated active human of
  this workspace becomes `<@U…>`. An email-sourced identity must still own that normalized
  email. Absence or rejection posts the escaped display name, unless the name contains the
  email, in which case the name is omitted. A confirmed mention that cannot be shown refuses
  the send. The email is never posted. Caller mrkdwn is sent verbatim, so a user-group handle
  is not parsed, and it cannot produce a broadcast or user-mention token. A date link is
  preserved only when it has no raw angle bracket. A quoted subject is dequoted before
  percent-decoding, and that spelling is matched in both literal and decoded form.
  A link target is percent-encoded. An input carrying a Slack user id is refused.
  A 429 or outage posts nothing. A direct message does not take this path.

## Known limits

- The active-generation recheck is one read before each bot call: a disconnect that commits between that read and the request does not stop the request.
- A mention is revalidated immediately before `chat.postMessage`. A deactivation between that
  answer and the post is not recalled.
- The audit records the payload submitted to Slack. Slack's returned message is not re-parsed.
- A DM attempt whose email lookup is under way when the User's OIDC link commits may still address the email-matched Slack User; the next attempt uses the link.
- The top-level `text` field has no verbatim flag; a user-group handle there can still be parsed.
- The App user reference is send input. The caller re-reads it in the attempt, as for a DM. The Package has no user table and does not re-read one.
- If every key that sealed a `disconnecting` envelope is lost, the Package cannot revoke it (`secret_unavailable`). An operator revokes the App in Slack, then deletes the row.
- The `openid`-only workspace claim is proven against the fake provider of the tests, not yet against a real Slack token (go-silex/unkillable-kit#419).

## Development

- Where to add: `src/authorize.ts`, `src/install.ts`, `src/oidc.ts`, `src/link.ts` for the flows; `src/bot.ts`, `src/identity.ts`, `src/post.ts`, `src/mention.ts`, `src/channels.ts`, `src/disconnect.ts` for bot calls; `src/vault.ts` for the envelope.
- Test: `bun run --filter @kit/slack test`
- Typecheck: `bun run --filter @kit/slack typecheck`
