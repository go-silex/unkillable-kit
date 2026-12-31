import type { HostedDispatch, HostedDispatchOptions } from '@kit/auth/hosted-dispatch'
import type { EdgeFastMCP } from 'fastmcp/edge'
import type { HostedMcpIdentity } from '../identity'
import type { HostedEdgeTool } from './edge-tool-annotations'
import {
  type ConsentPolicy,
  type ConsentPresentation,
  type Fallthrough,
  type HostedMcpEnv,
  type IdentitySource,
  stripOauthHelper,
} from './env'
import { allowDynamicClientRegistration, isReservedPath, mcpPublicOrigin } from './host-policy'
import { snapshotPresentation } from './presentation'
import type { HostedShell } from './shell'
import type { AuthorizeAdmission, GrantAdmission } from './token-admission'

/**
 * A `fetch`-only handler. A co-located product Worker keeps its other handlers
 * (`queue`, `scheduled`, …): `export default { ...productWorker, fetch: hosted.fetch }`.
 */
export type HostedMcpWorker<Env extends HostedMcpEnv> = {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response>
}

/** In-process access to declared App operations, scoped to this MCP request. */
export type HostedToolDispatch = Pick<HostedDispatch, 'fetch'>

interface HostedRegistrationServer extends EdgeFastMCP {
  addTool<T>(tool: HostedEdgeTool<T>): this
}

export type HostedMcpWorkerOptions<
  Env extends HostedMcpEnv,
  AppEnv extends { Bindings: Env } = { Bindings: Env },
> = {
  name: string
  version?: string
  /**
   * Server-level usage guidance returned as `result.instructions` on `initialize`. Guidance for
   * the client model only: it never grants, narrows or admits anything. Omitted: no member.
   */
  instructions?: string
  /** Called after grant admission; `env` excludes OAUTH_PROVIDER. */
  register: (
    server: HostedRegistrationServer,
    call: { identity: HostedMcpIdentity; env: Env; dispatch?: HostedToolDispatch },
  ) => void
  /** Deny-only admission for an existing OAuth grant. The environment excludes OAUTH_PROVIDER. */
  grantAdmission?: GrantAdmission<Env>
  /**
   * Deny-only admission of a new authorization, asked on `/authorize` immediately before the OAuth
   * grant is created or replaced, with or without a consent page. `false` refuses; throw when the
   * answer is unknown. The environment excludes OAUTH_PROVIDER.
   */
  authorizeAdmission?: AuthorizeAdmission<Env>
  identityPort: IdentitySource<Env>
  /** Passed verbatim to `identityPort.resolve`. */
  apiBaseUrl: (env: Env, request: Request) => string
  /** Default `always`. Not read from the request. */
  consent?: ConsentPolicy
  /** Static text and bounded branding for Kit-owned authorization pages. */
  consentPresentation?: ConsentPresentation
  /**
   * Omitted, an OAuth grant expires after 90 days without a refresh. Set, it is a fixed lifetime
   * from the code exchange that no refresh extends: `0` (no refresh tokens) or an integer of at
   * least 60 seconds; otherwise creation throws.
   */
  refreshTokenTTL?: number
  /** Product routes when the shell fronts the product Worker. Omitted: 404. */
  fallthrough?: Fallthrough<Env>
  /** Supply the served Hono App and its Kit authorization instance together. */
  app?: HostedDispatchOptions<AppEnv>['app']
  authorization?: HostedDispatchOptions<AppEnv>['authorization']
  /**
   * Off by default. `true` serves the dedicated `/mcp-key` route, where an Organization-bound `sk_`
   * key presented as `Authorization: Bearer` runs tools when it allows the `mcp` surface (ADR-0015
   * D1); `/mcp` stays OAuth-only. Requires `app` and `authorization`: tools reach data through
   * `dispatch`, under the key's own identity.
   */
  apiKeyBearer?: boolean
}

/** Cloudflare KV's minimum expiration window; the provider refuses a shorter refresh TTL. */
const KV_MIN_TTL_SECONDS = 60

export function createHostedMcpWorker<
  Env extends HostedMcpEnv,
  AppEnv extends { Bindings: Env } = { Bindings: Env },
>(opts: HostedMcpWorkerOptions<Env, AppEnv>): HostedMcpWorker<Env> {
  const consent = opts.consent ?? 'always'
  const consentPresentation = snapshotPresentation(opts.consentPresentation)
  const grantAdmission = opts.grantAdmission
  if (grantAdmission !== undefined && typeof grantAdmission !== 'function') {
    throw new TypeError('grantAdmission must be a function')
  }
  const authorizeAdmission = opts.authorizeAdmission
  if (authorizeAdmission !== undefined && typeof authorizeAdmission !== 'function') {
    throw new TypeError('authorizeAdmission must be a function')
  }
  const { app, authorization, register } = opts
  if (Boolean(app) !== Boolean(authorization)) {
    throw new TypeError('app and authorization must be configured together')
  }
  const apiKeyBearer = opts.apiKeyBearer
  if (apiKeyBearer !== undefined && typeof apiKeyBearer !== 'boolean') {
    throw new TypeError('apiKeyBearer must be a boolean')
  }
  if (apiKeyBearer && !app) throw new TypeError('apiKeyBearer requires app and authorization')
  const instructions = opts.instructions
  if (instructions !== undefined && typeof instructions !== 'string') {
    throw new TypeError('instructions must be a string')
  }
  const ttl = opts.refreshTokenTTL
  // The provider checks this when built, per request, where a bad value would fail every route.
  if (ttl !== undefined && ttl !== 0 && !(Number.isInteger(ttl) && ttl >= KV_MIN_TTL_SECONDS)) {
    throw new TypeError(
      `refreshTokenTTL must be 0 or an integer of at least ${KV_MIN_TTL_SECONDS} seconds`,
    )
  }
  const settings = {
    app,
    authorization,
    authorizeAdmission,
    consent,
    consentPresentation,
    grantAdmission,
    instructions,
    register,
    apiKeyBearer: apiKeyBearer === true,
  }
  let shell: HostedShell<Env> | undefined

  return {
    async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
      const url = new URL(request.url)
      // The shell only ever answers reserved paths, so a product route neither loads its
      // OAuth and MCP code nor builds a provider, on any origin and with any configuration.
      if (!isReservedPath(url.pathname)) {
        if (!opts.fallthrough) return new Response('Not found', { status: 404 })
        return opts.fallthrough(request, stripOauthHelper(env), ctx)
      }
      const pinned = mcpPublicOrigin(env, url)
      if ('error' in pinned) return new Response(pinned.error, { status: 500 })
      // The provider is built for the configured origin only. Any other origin a request names
      // (cleartext, a preview host, a forged Host) has no shell.
      if (pinned.origin !== url.origin) return new Response('Not found', { status: 404 })
      // Read on arrival, as when the provider was built before any await: the import yields.
      // Registration is decided on this env; a copy drops inherited and non-enumerable bindings.
      const arrival = {
        origin: pinned.origin,
        registration: allowDynamicClientRegistration(env, url),
        name: opts.name,
        refreshTokenTTL: opts.refreshTokenTTL,
        identityPort: opts.identityPort,
        apiBaseUrl: opts.apiBaseUrl,
      }
      const requestEnv = { ...env }
      if (!shell) {
        // Dynamic on purpose: evaluating the shell is the startup cost product routes skip.
        const { createHostedShell } = await import('./shell')
        shell ??= createHostedShell(opts, settings)
      }
      return shell.fetch(request, requestEnv, ctx, arrival)
    },
  }
}
