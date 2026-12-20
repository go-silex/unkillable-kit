# `@kit/mcp`

Kit MCP conventions around FastMCP: ToolCatalogue, public Zod shapes, agent wire constants, and a fail-closed execute wrap. It does not authorize calls.

## Add a tool

```ts
import { createToolCatalogue, toolRefusal, type ToolDef } from '@kit/mcp'
import { FastMCP } from 'fastmcp'
import * as z from 'zod'

const input = z.object({ q: z.string().optional() })
const myTool: ToolDef = {
  name: 'my_tool',
  description: 'Example',
  input,
  effect: 'read', // descriptive only — not authorization
  auth: 'none', // descriptive only — not authorization
  execute: async (args) => {
    const { q } = input.parse(args)
    if (!q) return toolRefusal({ code: 'QUERY_REQUIRED' })
    return { ok: true, q }
  },
}

const catalogue = createToolCatalogue([myTool] as const)
const server = new FastMCP({ name: 'my-mcp', version: '0.0.1' })
catalogue.registerAll(server) // sole registration path
```

`effect` and `auth` are hints. `registerAll` does not authorize from them, and hosted `tools/list` publishes only declared `annotations`. Do not confuse them with `@kit/flows` `grantClass`, which is authority.

Return `toolRefusal` for a client-safe domain refusal (`isError: true`; not checked against success `output`). `{ ok: false }` stays a success. Do not advertise that success schema as MCP `outputSchema`. Declare `fastmcp` at `^4.23.8` or newer so Edge forwards the error flag. Import wire budgets and public error codes from `@kit/mcp`; do not redeclare them.

## Hosted shell

`@kit/mcp/hosted` is the optional authorization-server shell ([ADR-0015](../../docs/kit/architecture/adr/0015-mcp-remote-oauth-worker.md)). Declare `@cloudflare/workers-oauth-provider` and `fastmcp` in the importing App. The shell loads on the first request to a reserved path; product routes reach `fallthrough` without evaluating it. Export `fetch: hosted.fetch` and keep the product's other handlers.

The shell owns `/mcp` (including `/mcp/`), `/authorize`, `/token`, `/register` and `/.well-known/oauth-*`. `/mcp-admin` is 404. Encoded, trailing-slash and doubled-slash forms are 404, except paths beginning `/mcp/` or `/mcp-key/`. Bind `OAUTH_KV`. Set `MCP_PUBLIC_URL` to the public https origin; tokens bind to it, never to `Host`. Unset, only a loopback host serves OAuth. Any other value is 500 on reserved paths and leaves product routes alone. A deployed compose must set `ENVIRONMENT` to `production` or `staging`, or a loopback-looking URL turns on development DCR.

`grantAdmission`: return `false` only for a decided refusal (token-phase denial revokes that OAuth grant). Throw when the answer is unknown (503, nothing revoked). A 401 alone revokes nothing. Key a durable denial on `userId` + `grantId`. Admission is not atomic with issuance. It does not run on the key route. `consent` defaults to `always`; `skip` applies only when a product-registration receipt is already visible. Do not rewrite consent HTML.

`apiKeyBearer: true` requires `app` and `authorization` and serves `/mcp-key`. Off, that prefix is 404. `/mcp` stays OAuth-only. Tools must `dispatch` through guarded App routes. The forwarded request drops `Authorization`; `authorization.view(c).identity.keyId` is the same row id as REST ([API key scopes](../auth/README.md#api-key-scopes)). No refusal falls back to another identity. The route has no CORS headers. A rollback to a Kit from before surfaces refuses keys that store surface entries until they are re-minted.

A new authorization from a registered client replaces that User's earlier grant for the client and resource. A CIMD client keeps earlier grants until revoke or expiry, because its `client_id` is shared. Nothing caps how many a User holds.

## Retire hosted grants

Raising a User's credential generation retires that User's earlier hosted MCP grants.
It ends Better Auth sessions only on builds that
[check the session stamp](../auth/README.md#session-credential-generation) (v0.26.0 and later).
For v0.25.0, [end sessions separately](../auth/README.md#end-sessions-during-maintenance).
Before each update, confirm the
[`credential_generation` Kit migration](../db/kit-schema/0029_credential_generation.sql)
is applied. Do the operation per affected [Deployment](../../docs/kit/deploy-cloudflare.md#2-isolation-non-negotiable),
staging first, then production.

On a Kit upgrade that changes how grants are bound, retire them for all Users only after the
updated identity ticket API (if used) and hosted MCP Worker serve all traffic. For the
[v0.26.0 cutover](../auth/README.md#cut-over-to-v0260), verify the entire fleet has switched, then
retire grants while traffic is still paused and before clients authorize again.

When rolling back to v0.25.0, use the same commands during the
[rollback pause](../auth/README.md#roll-back-to-v0250), before switching Workers. You do not need
to finish the v0.26.0 rollout first.

If a Worker secret changed during preparation, complete the
[post-change routing check](../../docs/kit/deploy-cloudflare.md#routing-after-a-worker-secret-change)
before proceeding. Run the following checks separately in each affected Deployment:

1. **Before pausing or updating.** For a dedicated test client and an in-scope User, obtain an
   access token and confirm a successful `200` from a read-only `/mcp` request such as `tools/list`.
   Do this as the last authenticated check before the pause, or immediately before retirement if
   there is no pause. Do not start without that baseline. Record the token's issuance time and
   expiry (`expires_in`) without recording the token. Allow enough remaining lifetime to finish
   the post-update check before expiry.
2. **Verify the data before reopening.** [Verify MCP routing and D1](#verify-mcp-routing-and-d1).
   Immediately before the update, save a restricted baseline of `id` and `credential_generation`
   for every targeted User, including the test User. After the update, `LEFT JOIN` those baseline
   IDs to the remote `user` table and require a `COUNT(*)` of zero for missing rows or generations
   not greater than that User's saved value. Repeat the routing and binding check before reopening.
   Set a short deadline for both HTTP observations that ends before the old token expires. Stop
   if any prerequisite is missing, and keep the barrier in place if one was used.
3. **Observe `/mcp` immediately after reopening** (or just after the data checks without a pause).
   On the verified version, repeat the same uncached request with the same pre-retirement access token.
   Expect the Kit's `401` (`Unauthorized` with an `invalid_token` Bearer challenge) before any
   refresh, reauthorization or provider cleanup. Only then authorize the test client again and
   expect `200` on the same version. Any other result, inconclusive response, or deadline missed
   before both checks pass is a failed witness. If a barrier was used, immediately reinstate and
   [verify it](../auth/README.md#pause-and-drain-the-fleet) before diagnosing. An edge refusal, a
   provider token error, a missing baseline or an expired token cannot pass this witness.

The `401` witnesses refusal for the tested token, not why the request was refused or which other
Users were updated. The data and version checks establish the retirement before reopening; only
those checks are available between reopening and the HTTP witness.

Run each command from the Product API App. Use the `database_name` for the
`DB` binding in the corresponding Wrangler environment: it must point to that
Deployment's Better Auth D1. Keep `--remote`; without it, Wrangler updates
the local database.

**Staging:** If affected, confirm the prerequisites above for staging, then
replace `<staging-db>` and run:

```bash
bunx wrangler d1 execute "<staging-db>" --remote --env staging --command "UPDATE user SET credential_generation = credential_generation + 1"
```

**Production:** If staging is affected, wait for its data checks and HTTP witness to pass.
Confirm the prerequisites separately for production, then replace `<production-db>` and run:

```bash
bunx wrangler d1 execute "<production-db>" --remote --env production --command "UPDATE user SET credential_generation = credential_generation + 1"
```

To retire grants for just one User, use the same D1 target and replace the SQL with
`UPDATE user SET credential_generation = credential_generation + 1 WHERE id = '<user-id>'`.

Affected MCP clients must authorize again, and consent or identity tickets bound to an earlier
generation must start authorization again. API keys are unchanged. No deletion in provider KV is
needed for retirement.

Refresh is a supplementary observation, not proof of retirement. When Kit admission observes an
earlier generation on a refresh or code exchange, it returns `invalid_grant` with
`Authorization revoked`. The provider tries to delete that OAuth grant and its tokens from KV
before responding; once the deletion is visible, a later refresh can instead return
`invalid_grant` with `Grant not found`. An unavailable D1 read returns `503`
`temporarily_unavailable` and does not trigger that deletion. A refresh can also return
`invalid_grant` before any retirement because of the [KV storage limits](#known-oauth-storage-limits).

If you restore the Better Auth D1 from a bookmark, reconcile User generations against a
pre-restore export before reopening. Follow [D1 auth reconciliation](../auth/README.md#reconcile-authentication-after-a-d1-restore)
as part of [D1 recovery](../../docs/kit/deploy-cloudflare.md#recover-a-migration-d1-time-travel),
instead of the increment above. D1 Time Travel does not restore `OAUTH_KV`.

### Verify MCP routing and D1

Make this check for every retirement, including standalone changes, cutover, rollback and D1
recovery. Inventory every live entrance to hosted MCP, including custom domains, Worker routes,
relays, and any active `workers.dev`, Preview or Version URLs. For each Worker, confirm its
[single-version deployment](../../docs/kit/deploy-cloudflare.md#routing-after-a-worker-secret-change)
using the exact resolved Worker name. Match the expected version ID using an uncached check
on the Worker behind each entrance that is live or will reopen, and confirm the intended build
enforces hosted grant generations. Keep unverified entrances closed. During a pause use only
the approved anonymous checks and keep fixed-version URLs closed.

For each verified version, read the `DB` binding ID with
[`wrangler versions view <version-id> --name <resolved-worker-name> --json`](https://developers.cloudflare.com/workers/wrangler/commands/workers/#versions-view).
Each ID must match the remote D1 where generations are raised, not just its name. If the check
fails, stop before raising generations or reopening any affected route.
Keep deploys and routing changes paused through verification and any required HTTP witness,
except for the planned cutover or rollback. Repeat this check after any switch, before reopening.

## Known OAuth storage limits

`@cloudflare/workers-oauth-provider` stores hosted MCP OAuth state in `OAUTH_KV`.
[Workers KV](https://developers.cloudflare.com/kv/concepts/how-kv-works/#consistency) is
eventually consistent and has no atomic compare-and-set.

- **Refresh.** [Workers KV allows one write per second to the same key](https://developers.cloudflare.com/kv/platform/limits/).
  To space the initial grant write and the rewrite on code exchange, the Kit returns the code
  at least one second after the authorization grant write completes, on the
  [Workers I/O clock](https://developers.cloudflare.com/workers/runtime-apis/performance/).
  After a successful `/token` code exchange or refresh, the Kit waits another second on the same
  clock before returning the tokens. A client that waits for that successful response before
  sending its next request leaves a full write window after the completed rewrite. The Kit arms
  each timer only after the provider returns successfully.
  Errors are returned without waiting. These waits do not space concurrent `/token` requests for
  the same grant or change KV propagation. A refresh can still return `invalid_grant` without
  issuing tokens, requiring the client to authorize again.
- **Revocation.** Deleting a grant from KV is not immediately final.
  [Retire hosted grants](#retire-hosted-grants) uses a separate check: admission reads the
  User's current credential generation in primary D1 at [`/mcp`](src/hosted/shell.ts) and at
  [`/token`](src/hosted/token-admission.ts) for code and refresh exchanges.
  [Authorization and consent](src/hosted/account-admission.ts) also check the live generation.
  Earlier generations remain refused even if the KV grant is still visible.
- **Authorization codes.** The provider does not strictly guarantee single use. Public clients
  must use PKCE; an exchange without PKCE must supply the redirect URI. The code is still bound
  to its client, and a redirect URI supplied at exchange must match the one used at authorization.

Upstream: [refresh rotation](https://github.com/cloudflare/workers-oauth-provider/issues/214),
[new grant visibility](https://github.com/cloudflare/workers-oauth-provider/issues/419),
[code consumption](https://github.com/cloudflare/workers-oauth-provider/issues/420) and
[grant deletion](https://github.com/cloudflare/workers-oauth-provider/issues/428).

## Probes

Consent, fallthrough and OAuth grant admission are tested through the public hosted handler. See [testing](../../docs/kit/testing.md). Dogfood connect lives in `apps/mcp-example`, not `smoke:mcp`.

## Development

- Test: `bun run --filter @kit/mcp test`
- Typecheck: `bun run --filter @kit/mcp typecheck`
