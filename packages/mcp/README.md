# `@kit/mcp`

Kit MCP conventions around FastMCP: **ToolCatalogue**, public Zod shapes, agent wire SSOT, and fail-closed execute wrap (input budget + public tool errors).

## Add a tool (product pattern)

```ts
import { createToolCatalogue, toolRefusal, type ToolDef } from '@kit/mcp'
import { FastMCP } from 'fastmcp'
import * as z from 'zod'

const input = z.object({ q: z.string().optional() })
const myTool: ToolDef = {
  name: 'my_tool',
  description: 'Example kit-style tool',
  input,
  effect: 'read', // descriptive only — NOT authorization
  auth: 'none', // descriptive only — NOT authorization
  execute: async (args) => {
    const { q } = input.parse(args)
    if (!q) return toolRefusal({ code: 'QUERY_REQUIRED' })
    return { ok: true, q }
  },
}

const catalogue = createToolCatalogue([myTool] as const)
const server = new FastMCP({ name: 'my-mcp', version: '0.0.1' })
catalogue.registerAll(server) // sole registration path
// smoke expected set: catalogue.names
```

## Effect / auth annotations

`effect` and `auth` on `ToolDef` are **descriptive hints for agents/docs only**.  
`registerAll` does **not** branch on them for authorization. Real auth remains in the handler and API (Bearer `sk_…`).

Do not carry that intuition into `@kit/flows`: its registry field `grantClass` **is** authority —
`grantClass: 'mintable'` is what `mintCapabilityGrant` puts in a Capability Grant ceiling. The two
fields are named apart for that reason (Roxabi/roxabi-boilerplate-cf#243).

For hosted tools, set `annotations` on a `ToolDef` or on a tool passed directly to
`register`'s `server.addTool`. The hosted `tools/list` reply publishes the declared MCP
hints (`title`, `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`);
it does not infer them from `effect` or `auth`, or add defaults. These hints never
authorize a call. Stdio catalogue registration is unchanged.

## Tool results and errors

Return `toolRefusal(payload)` from `execute` for an explicit domain refusal. The tool author is
responsible for supplying a client-safe JSON object; `ToolRefusal` is the exported opaque result
type. `registerAll` sends the same serialized data as MCP `isError: true` in both
`structuredContent` and JSON text. A refusal bypasses the tool's success `output` schema.
Never include secrets or internal exception details in the payload.

Ordinary results, including `{ ok: false }`, are not implicitly classified as refusals: they
remain successes and are validated against `output` when present. Existing `whoami` status
results remain in this ordinary domain channel.

An infrastructure error is also a tool result: `isError: true`, with the same `{ code, message }`
in `structuredContent` and JSON text. `code` is one of `PUBLIC_TOOL_ERROR_CODES` and `message` is
the safe text of the `PublicToolError`:

| `code`              | Returned when                                                           |
| ------------------- | ----------------------------------------------------------------------- |
| `INVALID_ARGUMENTS` | The arguments fail the tool's schema or size limits, before `execute`   |
| `INTERNAL_ERROR`    | `execute` throws anything else, or its output fails the `output` schema |
| Any other           | `execute` throws `new PublicToolError(code)`                            |

Do not throw `INVALID_ARGUMENTS` from `execute`: clients read it as a call that never ran. Clients
read `structuredContent.code`, never the text. Do not reuse these codes in a `toolRefusal`:
the code is what tells the two apart. A protocol failure, such as an unknown tool, is a JSON-RPC
`error` instead, with no tool result. An error raised during a call does not prove that a write
failed: after `UNREACHABLE` or `INTERNAL_ERROR`, check before repeating it. The Kit never retries.

The catalogue validates successful output locally but does not advertise it as an MCP
`outputSchema`: MCP clients may validate structured refusals against an advertised schema even
when `isError` is true. Do not register that success schema as an MCP output schema without
addressing this distinction.

Both stdio and hosted Edge registrations use this same catalogue seam. Apps using FastMCP must
declare `fastmcp` at `^4.23.8` or a compatible newer version; older Edge releases do not forward
the error flag. `effect` and `auth` remain descriptive, never authorization.

## Wire SSOT

Import budgets, env key names, whoami status enum, and public error codes from `@kit/mcp` (`agentWire` / barrel). Do not re-declare stringly constants in apps.

## Hosted shell

`@kit/mcp/hosted` is the optional Worker authorization-server shell ([ADR-0015](../../docs/kit/architecture/adr/0015-mcp-remote-oauth-worker.md) D8). Its [export barrel](src/hosted/index.ts) defines the stable entry points, including `createProductClient`, `HostedToolDispatch`, and `isReservedPath`. Declare `@cloudflare/workers-oauth-provider` and `fastmcp` in the App that imports this subpath. Neither root `@kit/mcp` nor `@kit/mcp/hosted` loads either peer at import: the shell module, with the provider, the FastMCP Edge server and the consent page, is evaluated on the first request to a reserved path of the pinned origin, and the provider is still built per request. Product routes reach `fallthrough` without evaluating it. A bundling deploy still uploads that code; only its evaluation leaves startup.

```ts
import { createHostedMcpWorker } from '@kit/mcp/hosted'

const hosted = createHostedMcpWorker({
  name: 'product-mcp',
  version: '0.0.1',
  // Optional: returned as `result.instructions` on `initialize`.
  instructions: 'Server-level usage guidance for the client model.',
  identityPort: (env) => createProductIdentityPort(env),
  apiBaseUrl: (env) => env.API_BASE_URL,
  app, // Optional: the composed Hono App and its Kit authorization instance.
  authorization,
  register(server, { identity, dispatch }) {
    createProductCatalogue({ identity, dispatch }).registerAll(server)
  },
  consentPresentation: {
    locale: 'en',
    serviceName: 'Product',
    brand: {
      logoPath: '/brand/product-logo.svg',
      backdropPath: '/brand/product-backdrop.webp',
      accentColor: '#243b53',
      serifHeading: true,
    },
  },
  // Optional deny-only policy (ADR-0015 D2).
  // Throw when the answer is unknown; `false` denies, and a token-phase denial revokes.
  async grantAdmission({ userId, grantId }, env) {
    return !(await isProductGrantDenied(env, userId, grantId))
  },
  // Optional deny-only policy on a new authorization, before any OAuth grant exists.
  // Throw when the answer is unknown; `false` refuses. Neither touches an earlier grant.
  async authorizeAdmission({ userId, clientId }, env) {
    return isProductMemberActive(env, userId, clientId)
  },
  // Optional: trusted product routes in this same Worker.
  fallthrough(request, env, ctx) {
    return productWorker.fetch(request, env, ctx)
  },
})

// The shell answers `fetch` only; keep the product's `queue`, `scheduled`, … handlers.
// A dedicated Worker with no product handlers exports `hosted` itself.
export default { ...productWorker, fetch: hosted.fetch }
```

`instructions` is plain text the hosted `/mcp` and `/mcp-key` endpoints add as
`result.instructions` to the `initialize` reply, in both JSON and SSE responses. It is
guidance for the client model only: it never grants, narrows or admits anything, and it is
not read from the request. Omitted, the `initialize` reply is FastMCP Edge's own, byte for byte;
every other reply is unchanged either way. A stdio server sets `instructions` on `FastMCP`
directly.

`consentPresentation` controls Kit-owned OAuth documents. Omission gives English,
neutral pages with no images. The browser selects light or dark mode with its system
preference; no script or display cookie is needed. Use `locale: 'fr'` for French protocol
labels, or opt in to `locale: 'auto'` to use `Accept-Language` (English fallback).
`serviceName` and `disclosures: [{ label, text }]` are escaped plain text.

Pass the same normalized `VisualIdentityInput` used by other surfaces as
`consentPresentation.visualIdentity`. The factory resolves and snapshots its color roles
for both modes, display name and logo. The Kit owns the layout and uses system fonts.
Explicit `serviceName`, `brand.logoPath` and `brand.accentColor` retain precedence over
identity values. The legacy `accentColor` is `#RRGGBB` with readable button text chosen
by the Kit; `brand.serifHeading` selects system serif fonts for the heading.

The effective logo and optional `brand.backdropPath` must be trusted, root-relative static
SVG, PNG, JPEG, WebP or AVIF images. Serve them directly on the **OAuth origin**, without
redirects, queries or fragments. On a dedicated Worker, publish the files on that Worker's
static asset route, not on the separate App origin. On a co-located Worker, serve the files
from that origin's static assets (or its existing `fallthrough` for non-reserved paths);
do not send those paths to a SPA fallback. A logo requires a nonblank display name
(`serviceName` or the explicit Visual Identity name), shown as text even if images fail.

Do not rewrite the HTML or inject a Product stylesheet. Consent policy, security labels,
CSRF and the form remain Kit-owned.

### Local authorization errors

On `GET /authorize`, an invalid request with no client redirect to use returns `400`.
On `POST /authorize`, invalid or expired consent returns `401` and an invalid consent
submission returns `400`. These responses use the consent page's Visual Identity and language
when `Accept` explicitly allows `text/html`. Requests with no such media type (including
wildcards alone or `text/html;q=0`) keep the existing plain-text responses. The HTML tells
the person to start again from the MCP client; it contains no form, retry link or request
details. Product disclosures apply only to the consent decision.

- Validated OAuth client redirects are unchanged, including Deny and client-bound errors.
- Client metadata fetch, account admission, provider completion, configuration and unsupported
  method failures retain their existing responses, as do the token, registration, MCP and
  discovery endpoints. Unsupported `/authorize` methods still advertise `GET, POST`.
- Responses from the Product identity port (including sign-in redirects) and the Product
  `fallthrough` are passed through, not re-rendered.

The hosted shell requires a `DB` D1 binding pointing at the Product's Better Auth database. It uses one live authorization batch on identity resolution, consent submission, each code or refresh exchange, and each verified MCP request. Missing or disabled users are denied; failed or unrecognized required reads return `503`.

`register(server, { identity, env, dispatch })` runs once per admitted MCP request. `identity` is `{ userId, email?, apiKey?: { organizationId } }`; `apiKey` is present on the opt-in key route. Supply `app` and its `authorization` together, and declare each callable operation with `authorization.hosted(app, () => { /* register guarded routes */ })`. Without this pair, `dispatch` is absent.

A tool maps validated arguments to a declared operation and calls `dispatch.fetch({ method, path, organizationId })`. Use an explicit input ID or a server default for Organization-bound operations; for those, a nonempty outer `X-Org-Id` must match exactly and cannot select an Organization itself. Org-free operations omit `organizationId`, are not constrained by the outer `X-Org-Id`, and can discover the ID needed for a subsequent Org-bound call. Each dispatch loads live authority in at most one Kit D1 batch, up to eight dispatches shared by all tools in the outer request. Tools should map a refused response to a sanitized `toolRefusal(...)` and a 5xx to `PublicToolError('UNAVAILABLE')`, without forwarding the response's error details. Neither revokes the grant. The capability expires when the outer request ends.

`query` takes a string or an array per key (`{ tag: ['a', 'b'] }` sends `?tag=a&tag=b`). `headers` carries Product headers, such as `Idempotency-Key`, only when every matched handler declared the name with `authorization.hosted(app, register, { headers: ['Idempotency-Key'] })`; an undeclared name refuses the call before any handler runs. Credential, Organization selection, framing, hop-by-hop and client-address headers cannot be declared. Take header names from tool code, never from tool input.

The registration, identity-port, `apiBaseUrl`, `grantAdmission` and `authorizeAdmission` environments exclude `OAUTH_PROVIDER`. The identity port resolves the user; the provider mints tokens. It returns `{ userId, email?, credentialGeneration }` (`AttestedMcpIdentity`), where `credentialGeneration` is the User's credential generation read in the same statement that found the session live: `attestRequestSession` from `@kit/auth/snapshot` returns both. `userId` must be the attested ID unchanged (nonempty, no surrounding whitespace, no `:`), and `credentialGeneration` must be a nonnegative safe integer, or `/authorize` returns `500` before any consent page or code. There is no AsyncLocalStorage and the shell needs no `nodejs_compat`. `register`, `fallthrough`, and catalogue annotations are trusted caller code, not authorization points. Omitting `fallthrough` returns `404`.

The shell binds each new grant to the credential generation the identity port attested, once the
live User read on primary D1 confirms it is still current; otherwise `/authorize` refuses before
showing consent or issuing a code. A password reset, signed-in password change, or account disable
retires every earlier hosted grant. When the check observes an earlier generation, a protected
request gets `401` before any tools run. See [Retire hosted grants](#retire-hosted-grants) for
token exchange outcomes.
Re-enabling an account never restores earlier grants, and refresh never changes the generation.
Apply the `credential_generation` Kit schema migration before deploying; grants issued before it
have no generation, so their MCP clients must authorize once. Upgrading does not retire grants
that already carry a generation. The retirement procedure also works without a credential change.
Consent pages opened before a credential change must be restarted. The
comparison uses the existing live User read, with no extra D1 round trip.

`grantAdmission` is an optional extra deny-only policy ([ADR-0015](../../docs/kit/architecture/adr/0015-mcp-remote-oauth-worker.md) D2), evaluated after the live User check and never per dispatch. Omitted (absent or `undefined`), no extra policy applies. Any other non-function value makes `createHostedMcpWorker` throw a `TypeError`. Set, the factory keeps the function it was given at creation, and the shell asks it:

- `{ phase: 'request', userId, grantId, clientId }` on an authenticated `/mcp` request that passes D1, before `register`. The tuple comes from the public `unwrapToken` of the token the provider authenticated (`ctx.auth.token`); its `userId` must equal the token identity and `ctx.auth.userId`, and its client `ctx.auth.clientId`, or the shell denies the request without calling the callback.
- `{ phase: 'token', grantType, userId, grantId, clientId }` on every `authorization_code` or `refresh_token` exchange at `/token`, as the provider's `tokenExchangeCallback`: after the provider's own client, code or refresh-token, PKCE, redirect, expiry, resource and scope checks, and before any OAuth grant or token write. The tuple is the callback's own.

The input never comes from request headers, query, body or client metadata, and it carries no batch rows, token, props, scope or TTL. The predicate cannot mint or change them; its env still holds `OAUTH_KV`, so it is trusted code like the other hooks.

| Answer                          | `/mcp`                                                                                                                                                | `/token` (code or refresh)                                                                                                                                                                                                                                                                                                        |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `true`                          | continues unchanged                                                                                                                                   | issues unchanged: same props, scope, audience and TTLs                                                                                                                                                                                                                                                                            |
| `false`                         | `401` with a Kit-generated `invalid_token` Bearer challenge naming `/.well-known/oauth-protected-resource/mcp`, `no-store`, no tools; nothing revoked | `400` `invalid_grant`, no token; the provider revokes that OAuth grant and its tokens                                                                                                                                                                                                                                             |
| throw, rejection or non-boolean | `503` `no-store`, no challenge, no tools                                                                                                              | `503` `temporarily_unavailable`, `no-store`; no OAuth grant or token saved, issued or revoked. Provider writes made before the callback stay (a `private_key_jwt` client's assertion `jti` replay marker), so a retry needs fresh valid client authentication; it can then redeem the same code (while it lives) or refresh token |

`false` is terminal for that OAuth grant: the next refresh or code exchange revokes it, and the client must authorize again, which mints a new OAuth grant judged on its own. A `401` alone revokes nothing. So return `false` only for a decided refusal, and throw when the answer is unknown, for example on a failed store read. Admission is not atomic with issuance: an exchange admitted just before a denial becomes visible can still issue, and every later request and exchange of that OAuth grant is refused while the denial holds. Key a durable denial on `userId` + `grantId`. After a targeted revocation, keep it until no code, access token or refresh token of that OAuth grant can still be redeemed, whatever the provider's KV shows: the OAuth grant record being gone is not proof of cleanup. A permanent marker, as one Product keeps, is one way to do this, not a requirement for every `false`. Its storage and consistency are the caller's. With the seam set, each `/mcp` request adds one `OAUTH_KV` token read plus the predicate; the shell adds no timeout, retry or cache. Admission does not run on `/authorize`, the consent page or token revocation, changes no consent policy, and is not a tool authorization point. ADR-0015 D8 records why this seam exists with one evidenced Product consumer; nothing here claims that a Product has adopted or deployed it.

`authorizeAdmission` is the optional deny-only policy for a **new** authorization ([ADR-0015](../../docs/kit/architecture/adr/0015-mcp-remote-oauth-worker.md) D5), for a rule that must still hold when the person confirms. The shell asks it with `{ userId, clientId }`: the User the identity port attested and the client of the authorization request the provider validated. There is no grant ID, because no OAuth grant exists yet. It is asked once per positive authorization, on `POST /authorize` after Allow and on `GET /authorize` when `consent` completes without a page, after the live User, CSRF, consent-record and scope checks and immediately before the provider creates the OAuth grant and revokes the one it replaces. Rendering the page, Deny, and an invalid or expired form never ask it.

| Answer                          | `/authorize`                                                                                                |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `true`                          | completes unchanged                                                                                         |
| `false`                         | redirects to the client with `error=access_denied`; no code, no new OAuth grant, earlier grants unchanged   |
| throw, rejection or non-boolean | same, with `error=temporarily_unavailable`; the person can start again from the MCP client once it recovers |

On Allow, the provider first validates the consented request again: if the client was deleted or no longer registers that redirect URI, the App is not asked and the person gets the local `400`. After `true`, the shell reads the live User again, one more D1 batch: an account disabled or a credential generation retired while the App was deciding gets the usual `401`, and an unreadable one `503`, with no grant written or revoked. Both refusals consume the submitted consent form. The policy cannot skip or force the page, or change identity, scope or TTL. The shell adds no timeout, retry or cache, and the decision is not atomic with issuance: a change that lands after the answer does not stop that authorization. It is not asked again at `/token` or on `/mcp`; use `grantAdmission` to refuse an issued OAuth grant. Omitted (absent or `undefined`), nothing changes. Any other non-function value makes `createHostedMcpWorker` throw a `TypeError`, and the factory keeps the function it was given at creation.

The shell owns `/mcp` as a prefix (which covers the opt-in `/mcp-key` route), `/authorize`, `/token` (including revocation), `/register`, and `/.well-known/oauth-*`; they never reach `fallthrough`. `/mcp-admin` is `404`, and so is `/mcp-key` unless `apiKeyBearer` is on; closed DCR makes `/register` `403` `access_denied`; encoded, trailing-slash, and doubled-slash forms are `404`, except paths beginning `/mcp/` or `/mcp-key/`. A path beginning `/mcp/` stays with the OAuth provider like `/mcp` (its challenge without a valid token); one beginning `/mcp-key/` follows the [key route](#organization-bound-keys-on-the-mcp-key-route-opt-in). Protected-resource metadata lives at `/.well-known/oauth-protected-resource/mcp`, the URL the `401` challenge names; the bare form is `404`. OAuth exists only on the origin `MCP_PUBLIC_URL` configures. On any other origin (cleartext, a preview host, a forged Host) the reserved paths answer `404` and other paths still reach `fallthrough`; a missing or unusable `MCP_PUBLIC_URL` makes the reserved paths `500` instead. Exclude every reserved path from Cloudflare Access.

`consent` defaults to `always`: it renders a non-framable, uncached consent page naming the client name and id, the redirect scheme and host, and one warning for the redirect class (a program on this computer or a custom-scheme app; none for remote https). A CIMD URL `client_id` always shows it. `skip` suppresses it only when a positive product-registration receipt is visible (`createProductClient`). Open DCR and bare `OAuthHelpers.createClient` write none; a missing or not-yet-visible receipt shows the page (KV eventual consistency fail-closed). Temporary consent while a just-written receipt propagates is expected. `skip` on a public product client still does not authenticate the presenting program — only the receipt and PKCE verifier holder. `{ mode: 'demo-loopback', email }` suppresses it only for that email on a loopback non-production host. The stored 10-minute `OAUTH_KV` record binds identity, CSRF, GET-validated authorization request, and granted scope; its HttpOnly SameSite=Lax cookie is `mcp_consent_id; Path=/authorize` on loopback, otherwise `__Host-mcp_consent_id; Secure; Path=/`. The POST ignores its query, compares CSRF in constant time, deletes before completion, and clears the cookie; Deny redirects `access_denied` to the client. Single use is best effort only: KV get→delete is not atomic, but a replay holder can complete only the same client, redirect URI, and PKCE challenge. Hooks keep `OAUTH_KV`, whose write access can mint OAuth grants: they are trusted code.

Bind `OAUTH_KV`. Deployed composes set `ENVIRONMENT=production` or `staging`; otherwise a loopback-looking URL activates development DCR and `demo-loopback` policy. They also set `MCP_PUBLIC_URL` to their public https origin (MCP at `<origin>/mcp`), as `BETTER_AUTH_URL` pins Better Auth: tokens and metadata bind to it, never to a request Host. Unset, only a loopback development host serves OAuth, on its own origin. A value that is neither an https origin nor an http one on a loopback host is a configuration error: like a missing one, it answers `500` on the reserved paths and leaves product routes alone. CIMD requires `global_fetch_strictly_public`, which is its SSRF guard. Access tokens last 8 hours; an OAuth grant expires after 90 days without use, because each refresh restarts that period and there is no absolute cap. Set `refreshTokenTTL` for a fixed lifetime from the code exchange instead, which no refresh extends; it must be `0` (no refresh tokens) or an integer of at least 60 seconds, else `createHostedMcpWorker` throws. Only `mcp` scope is granted; other requested scope returns `invalid_scope` with state. Every error bound for the client's `redirect_uri` waits until the identity port authenticates the user. Plain PKCE, implicit flow, and token exchange are disabled. A redirect URI must be https, http on `localhost`, `127.0.0.0/8` or `[::1]`, or a custom scheme; any other http redirect answers `400` before the identity port or a consent page. Caller code never receives the shell's `OAUTH_PROVIDER`, so a product calling `createProductClient` builds its own helpers with `getOAuthApi`: workers-oauth-provider 1.x requires `resourceMetadata.resource` there (use `<MCP_PUBLIC_URL>/mcp`), and refuses a client none of whose redirect URIs qualifies; a custom scheme qualifies only with `allowPrivateUseRedirectUris: true`.

A new authorization from a registered client replaces the User's earlier OAuth grant for that client and resource. A CIMD client keeps its earlier OAuth grants until they are revoked or expire: its `client_id` is shared by every installation of the client, so an earlier OAuth grant may belong to another device or agent still in use. Nothing caps how many a User holds. To clean up provider records, page through the User's OAuth grants with `listUserGrants` and use `revokeGrant` on helpers built with `getOAuthApi` as above. Helpers built on the plain `OAUTH_KV` binding only delete: they do not write the [revocation record](#known-oauth-storage-limits) that the shell keeps, so pair them with a durable `grantAdmission` denial. The D1 generation check remains authoritative for credential changes.

### Organization-bound keys on the `/mcp-key` route (opt-in)

A Product may set `apiKeyBearer: true` in `createHostedMcpWorker`, alongside its composed `app`
and `authorization`. The option defaults to `false`; without both dependencies enabling it throws.
It serves a dedicated key route, `/mcp-key`. With the option off, `/mcp-key` and every path
beginning `/mcp-key/` answer `404`. With it on, a path beginning `/mcp-key/` (a trailing slash or
a sub-path) enters key admission like `/mcp-key`: it gets the refusals below, and an admitted key
gets `404`, because the MCP transport serves `/mcp-key` alone. Encoded forms such as
`/mcp%2Dkey`, and `//mcp-key`, answer `404` either way.
`/mcp` stays OAuth-only either way: a key sent there gets the provider's OAuth challenge.

```ts
const hosted = createHostedMcpWorker({
  // ...the hosted options shown above
  app,
  authorization,
  apiKeyBearer: true,
})
```

In the `register` callback above, retain the guarded `dispatch` path.
Tools must use `dispatch` through declared guarded App routes, never `identity` as authority.
For key identities, `identity.apiKey.organizationId` gives the binding and may be the default
Organization designation. The key's scopes, route policy, Organization binding and Module grants
are enforced as on REST. An outer `X-Org-Id` can only narrow a designation. `grantAdmission`
governs OAuth grants and does not run on the key route. A dispatched App route reads the admitted
key's ID as `authorization.view(c).identity.keyId`, the field a REST request with that key gets
([API key scopes](../auth/README.md#api-key-scopes)). The forwarded request carries neither the
key nor its hash.

Choose the default surfaces for new keys in the Product's issuance policy. Use
`encodeApiKeyScopes(scopes, surfaces)` from `@kit/auth` for the `scopes` value passed to
`insertApiKey`: for example, `encodeApiKeyScopes(['read'], ['mcp'])`. Choose `rest`, `mcp`,
or both. Existing keys without surface entries remain REST-only. Surfaces cannot be changed after
issuance; revoke and mint a new key. The Example API mint accepts optional `surfaces`, defaulting
to `['rest']`.

| Response | Key-route refusal                                                                                                                                                                                        |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `401`    | Missing Bearer, any Bearer that is not a key (OAuth tokens included), or a malformed, unknown, expired or revoked key, or an inactive User, Organization or membership.                                  |
| `403`    | Key lacks the `mcp` surface. A dispatch refused for scope, route policy, Module grant or Organization binding answers `403` to the tool (an unavailable Module `404`), which maps it to a `toolRefusal`. |
| `503`    | Required authentication or authorization state is unavailable.                                                                                                                                           |

No refusal falls back to OAuth or another identity. The key route creates no OAuth grant, token,
consent or KV write. The MCP transport and Product middleware receive the request without its
`Authorization` header, and the Kit never puts the key in tool output or logs; Product tools must
not echo or log it. Keep the key in a secret store, not a checked-in client configuration.

Configure a machine client with `https://mcp.example.com/mcp-key` and
`Authorization: Bearer sk_<your-key>`. For example, a
[Hermes static-header configuration](https://hermes-agent.nousresearch.com/docs/reference/mcp-config-reference):

```yaml
mcp_servers:
  product:
    url: "https://mcp.example.com/mcp-key"
    headers:
      Authorization: "Bearer sk_<your-key>"
```

In the [Claude API MCP connector](https://platform.claude.com/docs/en/agents-and-tools/mcp-connector),
use this entry in `mcp_servers` with a matching `mcp_toolset` in `tools`:

```json
{ "type": "url", "name": "product", "url": "https://mcp.example.com/mcp-key", "authorization_token": "sk_<your-key>" }
```

In [OpenAI Responses](https://developers.openai.com/api/docs/guides/tools-connectors-mcp), use
this entry in `tools`:

```json
{ "type": "mcp", "server_label": "product", "server_url": "https://mcp.example.com/mcp-key", "authorization": "sk_<your-key>" }
```

These are configuration fragments, not complete API requests. Static-header clients do not get
OAuth step-up. The key route has no CORS headers and is for machine clients; humans and OAuth
clients keep `/mcp`. A single URL for both waits for OAuth Client Credentials
([ADR-0015](../../docs/kit/architecture/adr/0015-mcp-remote-oauth-worker.md) D1). Keys stored with
surface entries are unusable on a Kit version before surfaces existed, so a rollback leaves them
refused until re-minted.

### Retire hosted grants

Raising a User's credential generation retires that User's earlier hosted MCP grants.
It ends Better Auth sessions only on builds that
[check the session stamp](../auth/README.md#session-credential-generation) (v0.26.0 and later).
For v0.25.0, [end sessions separately](../auth/README.md#end-sessions-during-maintenance).
Before each update, confirm the
[`credential_generation` Kit migration](../db/kit-schema/0029_credential_generation.sql)
is applied. Do the operation per affected [Deployment](../../docs/kit/environments.md#2-isolation-non-negotiable),
staging first, then production.

On a Kit upgrade that changes how grants are bound, retire them for all Users only after the
updated identity ticket API (if used) and hosted MCP Worker serve all traffic. For the
[v0.26.0 cutover](../auth/README.md#cut-over-to-v0260), verify the entire fleet has switched, then
retire grants while traffic is still paused and before clients authorize again.

When rolling back to v0.25.0, use the same commands during the
[rollback pause](../auth/README.md#roll-back-to-v0250), before switching Workers. You do not need
to finish the v0.26.0 rollout first.

If a Worker secret changed during preparation, complete the
[post-change routing check](../../docs/kit/deploy-verify.md#routing-after-a-worker-secret-change)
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

#### Verify MCP routing and D1

Make this check for every retirement, including standalone changes, cutover, rollback and D1
recovery. Inventory every live entrance to hosted MCP, including custom domains, Worker routes,
relays, and any active `workers.dev`, Preview or Version URLs. For each Worker, confirm its
[single-version deployment](../../docs/kit/deploy-verify.md#routing-after-a-worker-secret-change)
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

### Known OAuth storage limits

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
- **Revocation.** A grant revoked through the shell stays revoked: a revocation request, a refused
  exchange or refresh, and replacement by a new authorization all record it in `OAUTH_KV` before
  deleting the grant. While the record exists, the grant and its tokens are refused as unknown, even
  if they are still stored. If the grant cannot be revoked, the revocation request fails, and so does a new
  authorization that would replace it: the client can start again. Each grant or token read also
  reads the record.
  - The record becomes visible as KV propagates, which can take a minute or more. Until then,
    another location can still accept the grant.
  - The record lasts one day longer than the grant lifetime, and at least 91 days. If you lower an
    explicit `refreshTokenTTL` longer than 90 days, a grant issued before can outlast its record:
    [retire hosted grants](#retire-hosted-grants) if that matters.
  - Code that deletes grants outside the shell, such as `getOAuthApi` helpers on the plain
    `OAUTH_KV` binding, writes no record. Pair it with a durable `grantAdmission` denial.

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

### Testing the grant write wait

- **Keep the real wait.** Add one second to the test's timeout for each successful authorization
  that returns a code and each successful `/token` code exchange or refresh.
- **Mock only in tests that don't check the wait.** In a Product App's Vitest test, use `vi.mock`
  to replace `waitForGrantWriteWindow` with an async no-op, as in the
  [Example App test](https://github.com/go-silex/unkillable-kit/blob/2959d97d0d1e0b278ac30d7779b915b1d59f06a4/apps/mcp-example/src/http-oauth.test.ts#L7-L10).
  The mock takes a path relative to the test file to the inherited
  `packages/mcp/src/hosted/grant-write-window.ts`, not a subpath of `@kit/mcp/hosted`.
  If you alias `@kit/mcp/hosted` in Vitest, point it at the same Kit source tree, not a built copy.
  This needs no Kit edits under the [Product consumer contract](../../docs/kit/product-consumer-contract.md#zones).

Keep the real wait outside these source-based tests. The Package's controlled-clock tests cover
the wait for [authorization](src/hosted/authorize.test.ts) and for [code exchange and refresh](src/hosted/token-response.test.ts).

## Probes

See [testing](../../docs/kit/testing/critical-path.md#mcp-contract-probes--non-claims) **CP-MCP-REG / SMOKE / REFUSAL / SCHEMA / BUDGET / GRANT-ADMISSION**. Consent policy, fallthrough and OAuth grant admission are tested through the public hosted handler in this package. Dogfood connect is **CP-MCP-HTTP-OAUTH** in `apps/mcp-example` (not `smoke:mcp`).
