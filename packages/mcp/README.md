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

Raising a User's credential generation retires that User's earlier hosted MCP grants. It ends Better Auth sessions only on builds that check the [session stamp](../auth/README.md#session-credential-generation). Confirm the `credential_generation` migration is applied. Do this per Deployment, staging then production, only after the updated identity ticket API (if used) and the hosted MCP Worker serve all traffic, and before clients authorize again.

### Verify MCP routing and D1

Run this for every retirement, cutover, rollback and D1 recovery. Inventory every live entrance to hosted MCP (custom domains, routes, relays, active `workers.dev`, Preview or Version URLs). For each Worker behind an entrance that is live or will reopen, confirm a single-version deployment under its exact resolved name, match the expected version ID with an uncached check, and confirm the build enforces hosted grant generations. Read each version's `DB` binding ID with `wrangler versions view <version-id> --name <worker> --json`: it must equal the remote D1 where generations are raised, not just its name. On any mismatch stop before raising generations or reopening. Keep unverified entrances closed and deploys paused; repeat after any switch, before reopening.

### HTTP witness

Before the pause, confirm `200` from a read-only `/mcp` call such as `tools/list` for a dedicated test client. Record issuance time and `expires_in`, not the token. After the update, that token must fail and a fresh authorization must succeed before reopening. KV deletion is best-effort; the D1 generation check is authoritative.

## Probes

Consent, fallthrough and OAuth grant admission are tested through the public hosted handler. See [testing](../../docs/kit/testing.md). Dogfood connect lives in `apps/mcp-example`, not `smoke:mcp`.

## Development

- Test: `bun run --filter @kit/mcp test`
- Typecheck: `bun run --filter @kit/mcp typecheck`
