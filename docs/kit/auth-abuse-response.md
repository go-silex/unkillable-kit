# Auth abuse response (kit)

**Issue:** B-auth-harden
**Audience:** platform super_admin / on-call kit operators

## What protects auth endpoints

| Control     | Store                       | Notes                                                          |
| ----------- | --------------------------- | -------------------------------------------------------------- |
| Rate limit  | **D1** `rate_limit_buckets` | Floor-aligned fixed window; **shared across Workers isolates** |
| Audit trail | **D1** `audit_events`       | Append-only; list API super_admin only                         |

In-memory Maps are **not** used. Multi-isolate safety = shared D1 counters.

### Better Auth: deny by default

The kit D1 limiter is the **only** Better Auth limiter. `createBetterAuth` pins Better Auth's own limiter off (`rateLimit: { enabled: false }`): it is memory per isolate, keyed `ip|path`, and on only when `NODE_ENV` is `production`. Pinning it off also turns off the rate-limit rules plugins declare (magic link's 5 / 60 s, for instance).

A Product mounts Better Auth per the [Better Auth mount contract](./product-consumer-contract.md#better-auth-mount):
the organization-route deny, then `throttleBetterAuthRequest` (`@kit/auth/repos/ba-throttle`),
then `auth.handler` and settlement of the final response. The Kit lists apply as follows:

- **Exempt:** exact `GET /api/auth/get-session` and `GET /api/auth/ok`.
- **Google start bucket:** exact `POST /api/auth/sign-in/social` with `application/json`,
  JSON `provider: "google"` and no `idToken` property. Classification reads at most 64 KiB.
- **Google callback bucket:** exact `GET /api/auth/callback/google`, charged before Better Auth
  handles OAuth state. A full callback bucket returns 429 independently of the address bucket.
- **OpenID buckets:** only with the opt-in provider and a mount that passes `auth`. See
  [OpenID server requests](#openid-server-requests).
- **Address bucket:** every other non-exempt request, including oversized or invalid JSON,
  other providers, `idToken` requests, `link-social`, callback POSTs and path variants.
  Organization routes return `404` before any throttle charge.
- **E-mail bucket (kit list):** `POST` to `sign-in/email`, `sign-in/magic-link`,
  `request-password-reset` and `send-verification-email`. These share one budget per
  address named in the body, lower-cased. An unreadable e-mail is a **400** before Better Auth.
- **Password reset (with `loginAddresses: { enabled: true }`).** Under ADR-0031, only a reset
  naming the current primary sends mail. It spends the e-mail budget of the address named and no
  other. For a User who gets no reset mail, first check that they entered their current primary: a
  verified secondary gets the same generic answer as an unknown address.
- **Session bucket:** non-exempt requests that carry a session, including Google start and
  callback, except session-ending `POST`s (kit list: `sign-out`, `revoke-session`,
  `revoke-sessions`, `revoke-other-sessions`). Each session has its own budget.

The source charge uses two D1 operations. The redirect branch creates no session and makes
no Google API call: it inserts one D1 verification row and issues a signed state cookie.
The throttle may read a session for its separate session bucket. The callback verifies state
before calling Google: one lookup, up to two on hash misses, expiry cleanup as applicable,
and a delete for valid state.
An oversized Google start can use the ordinary budget as before, so one address
may fund up to 40 dedicated starts plus 20 ordinary charges in one window.

Only exact `POST /api/auth/sign-in/email` can repay its IP charge: after admission, a 2xx/3xx
final response issuing a new session cookie triggers one guarded D1 UPDATE in the original
window. A full bucket rejects admission and is not reopened on request. E-mail and session,
sign-up and magic-link charges are never repaid. Magic-link verification may sign up a User
when public signup is enabled. On refund store error, preserve the response and charge;
the Kit warns `ba_address_refund_failed`.

New plugin endpoints follow the same rules. An endpoint that names an account by e-mail (e.g. email OTP) gets an e-mail bucket only once a kit PR lists it.

Trusted internal operations instead use `throttleBetterAuthActorRequest` before handling their
synthetic request. The caller authenticates a stable actor server-side and separately authorizes
the operation; model output and caller-controlled headers are not actor authority. This is not a
raw HTTP auth mount. It spends an isolated actor source bucket, not an IP or session bucket, while
using the same exemptions and e-mail policy. A shared recipient budget can deny both native and
internal requests, regardless of actor. Missing or blank actor identity is rejected.

In `apps/example-api/src/auth-throttle.test.ts`, the endpoint inventory detects e-mail and session-ending paths missing from the lists. Its HTTP cases and `packages/auth/src/repos/ba-throttle.test.ts` check the charges. A Product with other plugins runs the inventory against its own instance.

#### OpenID server requests

A sign-in or silent check through the [Kit client](../../packages/auth/README.md#openid-client-opt-in)
makes one browser request to the provider and four from the App's server: discovery twice, signing
keys once and one code exchange. Only the browser's requests spend the person's budgets.

| Request to the provider                                                              | Made by    | Budget                                                  |
| ------------------------------------------------------------------------------------ | ---------- | ------------------------------------------------------- |
| `GET /oauth2/authorize`, silent or not                                               | Browser    | Address, and session when signed in                     |
| `POST /sign-in/email`, other sign-in and recovery requests                           | Browser    | Unchanged: address or Google, e-mail, session           |
| `/.well-known/openid-configuration` or `oauth-authorization-server`                  | App server | `ba-auth-oidc-public:{ip}` only                         |
| `GET /jwks` once the provider has a signing key                                      | App server | `ba-auth-oidc-public:{ip}` only                         |
| `GET /jwks` before that: the read creates the key                                    | Anyone     | `ba-auth-oidc-first-key:{ip}` only                      |
| `POST /oauth2/token` with a valid client secret, even if the exchange then fails     | App server | `ba-auth-oidc-client:{clientId}` only                   |
| `POST /oauth2/token` with no, wrong or unknown credentials, or a disabled client     | Anyone     | `ba-auth-oidc-refused:{ip}`, and session when signed in |
| Any other provider path (`userinfo`, `introspect`, `revoke`, end session) or variant | Either     | Address, and session when signed in                     |

The client in the key is the one the provider's own check authenticated from the
`Authorization: Basic` header, the method `registerOidcClient` assigns. A `client_id` in the body or a
forwarding header never selects a budget. The check runs before the charge, for one counter read, at
most one client lookup and no body read, so failures at a shared address do not refuse a genuine
client. Refusals keep counting past their limit: at 6000 in one window (`BA_OIDC_UNVERIFIED_LIMIT`),
the address gets a 429 without any client check until the window ends. Authenticated exchanges never
count there. If clients, keys or counters cannot be read, the request fails with 500.

The key check costs one more read per `GET /jwks`. Overlapping first reads can each store a valid key,
so their limit stays at the 20 an address had before the split. A sign-in creates the key it needs
without a public read.

A visit made of a password sign-in to one App, a return to a second App and a silent check of the
first spent 15 address charges before this split. It now spends 3, plus 9 public reads and 3
exchanges charged to their clients.

### Fixed window + ~2× burst

Counters use `windowStartMs = floor(now / windowMs) * windowMs`.  
Across a window boundary, a client may briefly send up to **~2×** the configured limit (end of window + start of next). This is expected for MVP; escape hatches: Cloudflare Rate Limiting binding or shorter windows.

### Defaults (code constants)

| Surface                                  | Typical key                                                                                    | Limit / window                         |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------- | -------------------------------------- |
| Better Auth, address                     | `ba-auth:{ip}` (IPv4 or normalized IPv6 /64); `ba-auth:no-platform-ip` without a valid address | 20 / 15 min                            |
| Better Auth, Google redirect start       | `ba-auth-start:{ip}` · same address rules and fallback as `ba-auth:`                           | 40 / 15 min                            |
| Better Auth, Google callback             | `ba-auth-callback:{ip}` · same address rules and fallback as `ba-auth:`                        | 40 / 15 min                            |
| Better Auth, OpenID public documents     | `ba-auth-oidc-public:{ip}` · same address rules and fallback as `ba-auth:`                     | 6000 / 15 min                          |
| Better Auth, first OpenID signing key    | `ba-auth-oidc-first-key:{ip}` · same address rules and fallback as `ba-auth:`                  | 20 / 15 min                            |
| Better Auth, OpenID client exchange      | `ba-auth-oidc-client:{clientId}`                                                               | 600 / 15 min, per authenticated client |
| Better Auth, refused OpenID exchange     | `ba-auth-oidc-refused:{ip}` · same address rules and fallback as `ba-auth:`                    | 20 / 15 min                            |
| Better Auth, trusted internal actor      | `ba-auth-actor:{actorId}`                                                                      | 20 / 15 min, per server-verified actor |
| Better Auth, e-mail sign-in / mail sends | `ba-auth-email:{sha256(lower-cased e-mail)}`                                                   | 20 / 15 min, shared by the 4 paths     |
| Better Auth, login address proof         | `ba-auth-address-proof:{userId}`                                                               | 5 / 15 min, per holder                 |
| Better Auth, session holder              | `ba-auth-session:{sessionId}`, per session, not account                                        | 20 / 15 min                            |
| Admin create user                        | `admin-user-create:{actor}`                                                                    | 20 / 1 h                               |
| Invite create                            | `invite-create:{orgId}`                                                                        | 20 / 1 h                               |
| Invite accept                            | `invite-accept:ip:{ip}` · `invite-accept:sub:{subject}` without a platform address             | 30 / 1 h                               |
| API key mint                             | `mint:{subject}`                                                                               | (see me.ts)                            |
| Demo email / feedback                    | subject keys                                                                                   | (see routes)                           |

Better Auth limits are Kit constants (`BA_THROTTLE_LIMIT`, `BA_GOOGLE_OAUTH_LIMIT` and
`BA_THROTTLE_WINDOW_MS` in `@kit/auth/repos/ba-throttle`; the OpenID limits in
`packages/auth/src/policy/oidc-request-budget.ts`): tighten them through a Kit PR
or a Cloudflare edge rule, per the [mount contract](./product-consumer-contract.md#better-auth-mount).
With login addresses enabled, list, request, prove and promote spend the address and session
budgets. After validation and before sending or recording, request also spends the holder's
proof budget (`LOGIN_ADDRESS_PROOF_LIMIT`), then the `ba-auth-email` bucket of the requested
address, shared with the four paths above. Neither is repaid. A promotion refused with
`RECOVERY_IN_PROGRESS` is waiting for a reset handoff, not a budget refill. Retry after the
send finishes. If the Worker stopped during delivery, the reservation lasts until one reset
token lifetime after the token's expiry.
The others are constants in `apps/example-api` (no env overrides in this epic).

### Client address (`clientIp`)

`clientIp` (`@kit/auth/repos/rate-limit`) validates `cf-connecting-ip` and returns a bucket key,
else `null`. IPv4 keeps its dotted-decimal address; IPv4-mapped IPv6 uses the same IPv4 key. Other
IPv6 literals are normalized to their /64, so addresses and equivalent spellings in one /64 share
a bucket. This applies to both Better Auth and invitation acceptance. The header is an identity
**only behind the Cloudflare edge**, which overwrites it. Elsewhere it is caller-chosen or absent.
Local `wrangler dev` keeps a header the caller sends and sets the socket peer's address otherwise.
Other runtimes may send none, or anything. `X-Forwarded-For` is never read.

For operator lookup, an IPv6 key uses four lowercase hexadecimal hextets without leading zeroes, including explicit zero hextets, followed by `::/64`: for example, `2001:db8:0:0::/64`.

The /64 policy requires the actual IPv6 address to reach the Worker. Cloudflare Pseudo IPv4 in **Overwrite Headers** mode replaces `CF-Connecting-IP` with a pseudo IPv4 address, masking the IPv6 prefix; verify the Product's Cloudflare configuration and disable Pseudo IPv4 or use **Add Header** rather than **Overwrite Headers**.

On rollout, existing raw IPv6 keys are not migrated: the new /64 key starts a fresh window, and old rows remain subject to the retention behavior below.

### Residual risks (accepted)

- **Cross-site address lockout.** Cross-site GETs can exhaust a shared network's
  address budget until the window ends. The exact Google GET spends only the
  callback address budget. Top-level navigation can carry the `SameSite=Lax`
  cookie and spend the session budget. A Fetch-Metadata gate could reject
  cross-site non-navigation requests before any charge.
- **Address sharing and rotation.** Users behind a NAT or in one IPv6 /64 can
  lock one another out; each new IPv4 address or /64 has its own budget. E-mail
  and session limits still bound account-targeted guessing and mail sends, and
  token endpoints require a token issued by Better Auth. Stronger client
  identity or edge controls can reduce this risk.
- **Shared OpenID budgets.** Authorization requests, silent ones included, still
  spend the address budget: 20 per window for one network. All Apps and callers
  at one address share the public-document budget. An App that does not limit its
  own start and callback routes lets a visitor spend its client budget with
  invalid codes; other clients are unaffected. Six thousand refused exchanges
  from one address stop every exchange there until the window ends.
- **Known-e-mail lockout.** Twenty requests naming a known e-mail lock out
  sign-in, magic link, password reset and verification mail for the window.
  The shared budget stops guessing and mail bombing across addresses
  (Roxabi/roxabi-boilerplate-cf#394). The 429 and its log carry `{code, status}`,
  not the bucket. A proof-of-work or CAPTCHA step could let the owner through.
- **Alias mail bombing.** Provider-specific `+tag` and dot variants may share
  an inbox but have separate budgets. Magic-link requests can send to any
  syntactically valid address; verification checks the account later. A
  mailbox-normalized key could limit mail across aliases.
- **Off-edge address source.** Only the Cloudflare edge overwrites
  `cf-connecting-ip`. Without a valid address, ordinary, Google start and
  callback requests share their respective `no-platform-ip` buckets. Cross-zone
  subrequests share a Cloudflare address. E-mail and session limits still
  apply; another runtime needs its own trusted address source.
- **E-mail pseudonym.** Unsalted SHA-256 avoids storing e-mail in clear but is
  guessable from a list of addresses. Use a keyed hash if the table leaves the
  trust boundary.

**Retention.** An hourly [purge](./product-consumer-contract.md#configuration-without-forking-kit-files)
deletes up to 500 rows whose window started at least 25 h ago. A row stores no
window length, so the purge allows the maximum 24 h window plus 1 h for an
in-flight charge. On schedule, clear-text addresses and e-mail hashes can stay
up to 26 h, even for a 15-minute window. Missed runs, more than 500 expiries
(`rate_limit_purge_capped`), disabled crons, `wrangler dev`, and D1 Time Travel
can retain rows longer. Storing each row's window end would let the purge
remove it sooner.

### Fail-closed

If D1 is unavailable during a rate-limit check, the request fails with **500 `INTERNAL_ERROR`** — the limit is never skipped.

## Audit events

| Action              | When                                                                             |
| ------------------- | -------------------------------------------------------------------------------- |
| `user.created`      | Admin create-user; invite-path shell provision                                   |
| `platform_role.set` | Platform role assigned on create                                                 |
| `membership.add`    | Membership insert (admin create / invite accept)                                 |
| `first_login`       | First BA session create (password, magic, or set-password) — idempotent per user |
| `invite.accept`     | Invitation accepted                                                              |

Payloads use **allowlisted meta** only (no passwords, tokens, Authorization, cookie bodies).

### List recent events

```http
GET /api/admin/audit-events?limit=50&cursor=
```

- **Auth:** session cookie with platform role `super_admin` (`sk_` Bearer is 403)
- **401** unauthenticated · **403** API key, or session without `super_admin`
- Cursor format: `{createdAt}:{id}`

### Residual risk: best-effort write

Example API `appendAudit` failures leave completed mutations committed and log:

```json
{ "level": "error", "msg": "audit_append_failed", "action": "...", "requestId": "..." }
```

Alert on elevated `audit_append_failed` rates. Kit account enable/disable and notification destination creation/deletion batch mutations with audit. Full outbox / SIEM is out of scope.

## Response playbook

Run the SQL of this playbook from the product API app as `bunx wrangler d1 execute <db> --remote --env <env> --command "<sql>"`, as the [rollback runbook](./deploy-cloudflare.md) does. Without `--remote`, wrangler queries the local `.wrangler` database and still reports success.

1. **Identify spray** — on auth 429 spikes, note `cf-connecting-ip`. The log has only `{code, status}`; query live D1 buckets:
   `SELECT bucket_key, count, window_start_ms FROM rate_limit_buckets WHERE bucket_key LIKE 'ba-auth%' AND window_start_ms > unixepoch() * 1000 - 900000 ORDER BY count DESC LIMIT 50`.
   Match `900000` to `BA_THROTTLE_WINDOW_MS` (15 minutes). A full `no-platform-ip` bucket means missing or invalid `cf-connecting-ip`: check ingress.
2. **Confirm limits** — all requests on the same IPv4 address or IPv6 /64 share each budget
   across isolates (if not, check the D1 binding and migration). On a Google sign-in 429,
   check `ba-auth-start:` for qualifying starts and `ba-auth-callback:` for GET callbacks;
   other starts spend `ba-auth:`. The session budget also applies. For `ba-auth-email:`,
   match the lowercase hex SHA-256 of the lowercase e-mail.
3. **Inspect audit** — `GET /api/admin/audit-events` with a **super_admin session cookie** (not an API key) for create-user, role, invite, first_login anomalies.
4. **Contain** — turn off `ALLOW_PUBLIC_SIGNUP` and disable the affected account. Disable and
   password reset revoke sessions (`revokeSessionsOnPasswordReset: true` for reset). Both, plus
   signed-in password changes, retire earlier hosted MCP grants; re-enable does not restore them.
   To retire grants and end web sessions, see
   [Retire hosted grants](../../packages/mcp/README.md#retire-hosted-grants). Revoke API keys
   separately. Send the set-password link (`POST /api/admin/users/<user-id>/resend-welcome`) last.

   While the account's e-mail bucket is full, its self-service reset (`request-password-reset`) spends that bucket and gets 429 until the window ends.
5. **Tighten** — lower code constants and redeploy; optional CF WAF / Rate Limiting for edge volume.
6. **Product forks** — mount Better Auth per the
   [Better Auth mount contract](./product-consumer-contract.md#better-auth-mount). Never add a
   product-side throttle path list: the e-mail and session-ending lists change through a kit PR.
   Never send caller input directly to `auth.api.*` or `auth.fetch`: those calls do not charge
   buckets themselves. Trusted internal operations must use the actor admission contract and
   enforce their own authentication and authorization.

## Related

- ADR-0002 Better Auth only
- Frame/spec: product tracker
- Environments and example staging: [`docs/kit/environments.md`](./environments.md)
