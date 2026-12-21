# `@kit/mcp-example`

Kit dogfood MCP: **ping** and **whoami** over stdio and HTTP, plus **organization** over HTTP.

## Stdio (CI smoke)

```bash
bun run smoke:mcp
```

`CP-MCP-SMOKE` — JSON-RPC list + ping + whoami schema. Does **not** prove HTTP or OAuth. Stdio `whoami` still uses `sk_` → `GET /api/me`.

## Hosted Streamable HTTP + Worker MCP OAuth

The authorization server is `createHostedMcpWorker` from `@kit/mcp/hosted`. The hosted-only `organization` tool sends its input `organizationId` to a guarded Hono operation to read the caller's membership. The Worker uses the Kit provider wiring with the dogfood consent exception.

```bash
bun run --filter @kit/mcp-example dev:http
# wrangler dev --port 8788  → http://127.0.0.1:8788/mcp
```

Requires `example-api` on `http://127.0.0.1:8787` for Better Auth login / identity tickets.

The `DB` binding must point to the same D1 database as `example-api`; account status is checked live for authorization, token exchanges and every MCP request. For local development, run both Workers with the same Wrangler `--persist-to` directory so they share the local D1 state. Configure the binding to the API's database in each deployed environment. Missing or unavailable account state fails closed.

Connect Claude Code (no `--header` JWT, no stdio proxy):

```bash
claude mcp add --transport http kit-mcp http://127.0.0.1:8788/mcp
```

Then `/mcp` in the agent. The stored token is **Worker-issued**. Do not paste a JWT.

Probe: `apps/mcp-example/src/http-oauth.test.ts` (**CP-MCP-HTTP-OAUTH**), run via package `test`. Shell consent and fallthrough: `packages/mcp` hosted tests. Not folded into `smoke:mcp`.

Do **not** put Cloudflare Access in front of `/mcp`.

## Where to add

| To add                          | Edit                                                                                                                                |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Tool on stdio and HTTP          | `src/catalogue.ts` (`createExampleCatalogue`).                                                                                      |
| Stdio registration              | `src/index.ts` (`catalogue.registerAll`). Do not call `server.addTool` outside `registerAll`.                                       |
| Hosted-only tool                | The `register` callback in `src/create-mcp-worker.ts` (the `organization` tool is the sample). The Worker entry is `src/worker.ts`. |
| Identity port                   | `src/identity-port.ts`, passed from `src/worker.ts`.                                                                                |
| Catalogue test                  | `src/index.test.ts`. Names must match `REGISTERED_TOOL_NAMES`.                                                                      |
| HTTP, identity, or refusal test | `src/http-oauth.test.ts`, `src/identity-port.test.ts`, `src/refusal-transport.test.ts`.                                             |
