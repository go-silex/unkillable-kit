# @kit/slack

Server-only Slack capability for one Deployment: one workspace per Organization, User links, channel list and posts. With `history: true`, one bounded page of a channel the installation can already use. It owns no route, page or Notification Delivery. See [ADR-0021](../../docs/kit/architecture/adr/0021-slack-installations-and-notification-channel.md).

## Entry points

- `@kit/slack`: `createSlack(options)`. Never import it from browser code.
- `@kit/slack/schema`: opt-in `slack` set (`0030_slack.sql`).
- `@kit/slack/notifications`: typed adapter. The App owns guards and delivery.
- `@kit/slack/huddles`: separate personal opt-in. It does not change bot or OIDC scopes.

## Composition

Take Organization, User and session from the authenticated server context, never the body. `beginAuthorization` and `completeAuthorization` share one Better Auth session. Bind `database` to the primary D1 that holds both auth and Slack tables. `keyring` keys are dedicated non-extractable AES-256-GCM; to rotate, make the old key `previous`. A throwing audit sink logs `slack.audit_failed` and does not repeat the Slack effect. Calls use the injected `fetch` to `https://slack.com/api/*` only (10 s, redirects refused). There is no Slack SDK.

## Pitfalls

- The bot credential reaches D1 only as an envelope, bound by AAD to deployment, Organization, installation, workspace, generation and key id. A refused credential is never revoked.
- OAuth `state` is a SHA-256 hash, expires after 600 s, and is claimed once by the session that opened it. An installation commits only while that state and the installer's owner or admin role still hold, checked in the credential write.
- Writes are fenced on installation generation. A reinstall keeps the id and increments generation. A first install ends the Organization's other first-install flows, even after a later disconnect.
- `invalid_auth` marks the installation `disconnecting` and keeps the envelope. `token_revoked`, `account_inactive` and `token_expired` drop it. Disconnect marks `disconnecting` before `auth.revoke`. Only `revoked: true` or a proven-unusable credential deletes the row. Nothing retries on its own.
- If every key that sealed a `disconnecting` envelope is lost (`secret_unavailable`), revoke the App in Slack, then delete the row.
- The active-generation recheck is one read before each bot call. A disconnect that commits between that read and the request does not stop it. `conversations.info`, `users.info` and `chat.postMessage` are separate calls.
- A mention is a separate channel input, not a `postMessage` field. A rejected OIDC link does not fall through to email. A member outside the Organization is `identity_unavailable`; there is no name fallback. A DM whose email lookup is in flight when an OIDC link commits may still address the email match.
- History stays off unless `history: true`, which needs a reinstall for `channels:history` and `groups:history`. It does not follow a replies cursor. `has_more` without a cursor is `invalid_response`, not a complete page.
- `checkChannelAudience` does not post, and `postMessage` does not run it. Require success immediately before each send. It reads at most 3 pages and 25 member ids. `private_workspace_bots` only proves extra bots share `team_id`. A public channel is permanent `audience_unreadable` under that policy.
- OIDC asks for `openid` only. The workspace claim is proven against the test provider, not yet a live Slack token (go-silex/unkillable-kit#419). An email match needs `emailVerified: true` and a fresh `users.info`; an outage is not a validation.

## Huddles

`createSlackHuddles` is a separate user token, requested only on demand. The App binds one-use OAuth state to the session, stores the envelope, and decides consent. `list` returns references. `inspect` does not request transcript text; transcription start is not call start. `read` checks fresh metadata against the approved evidence before requesting text. The Package does not persist content. A withdrawal cannot recall a request already started. These flows use a synthetic provider.

## Development

- Test: `bun run --filter @kit/slack test`
- Typecheck: `bun run --filter @kit/slack typecheck`
