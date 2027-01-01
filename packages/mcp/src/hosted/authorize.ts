import {
  AuthorizationError,
  type AuthorizationErrorCode,
  type AuthRequest,
  CimdFetchError,
  type OAuthHelpers,
} from '@cloudflare/workers-oauth-provider'
import type { AttestedMcpIdentity, McpIdentityPort } from '../identity'
import { localAuthorizationPage } from './authorization-page'
import { clearConsentCookie, consentResponse, putConsent, readConsent, sameToken } from './consent'
import type { ConsentPolicy, HostedMcpEnv } from './env'
import { waitForGrantWriteWindow } from './grant-write-window'
import {
  AUTHORIZE_PATH,
  grantedScope,
  isUrlClientId,
  shouldAutoApproveConsent,
} from './host-policy'
import { grantMetadata, normalizeIdentity } from './identity-props'
import { consentLocale, type ResolvedConsentPresentation } from './presentation'
import { isProductRegistered } from './product-registered'
import type { AdmissionOutcome } from './token-admission'

export type AuthorizeEnv = HostedMcpEnv & { OAUTH_PROVIDER: OAuthHelpers }

export type AuthorizeDeps = {
  identityPort: McpIdentityPort
  /** `null` admits: the account is live and `credentialGeneration` is still its current one. */
  accountAdmission: (userId: string, credentialGeneration: number) => Promise<Response | null>
  /** The App's optional policy, asked only by `completeAs`. */
  authorizeAdmission?:
    | ((input: { userId: string; clientId: string }) => Promise<AdmissionOutcome>)
    | undefined
  apiBaseUrl: string
  consent: ConsentPolicy
  consentPresentation?: ResolvedConsentPresentation
}

function authorizationErrorResponse(
  error: AuthorizationError,
  headers?: Record<string, string>,
): Response {
  if (!error.redirectUri) {
    return new Response(error.description, { status: 400, headers })
  }
  const redirect = new URL(error.redirectUri)
  redirect.searchParams.set('error', error.code)
  redirect.searchParams.set('error_description', error.description)
  if (error.state) redirect.searchParams.set('state', error.state)
  if (error.issuer) redirect.searchParams.set('iss', error.issuer)
  return new Response(null, { status: 302, headers: { ...headers, location: redirect.toString() } })
}

/** RFC 6749 §4.1.2.1 error back to the client of a validated request. */
function redirectError(
  request: AuthRequest,
  code: AuthorizationErrorCode,
  description: string,
  headers?: Record<string, string>,
): Response {
  const { redirectUri, state, issuer } = request
  return authorizationErrorResponse(
    new AuthorizationError(code, { description, redirectUri, state, issuer }),
    headers,
  )
}

async function completeAs(
  env: AuthorizeEnv,
  deps: AuthorizeDeps,
  request: AuthRequest,
  scope: string[],
  identity: AttestedMcpIdentity,
  headers?: Record<string, string>,
): Promise<Response> {
  // Before the provider call: it writes the new grant, then revokes the one it replaces.
  const admission = await deps.authorizeAdmission?.({
    userId: identity.userId,
    clientId: request.clientId,
  })
  if (admission === 'denied') {
    return redirectError(request, 'access_denied', 'Authorization refused', headers)
  }
  if (admission === 'unavailable') {
    return redirectError(request, 'temporarily_unavailable', 'Service unavailable', headers)
  }
  if (admission) {
    // The App can take any time to answer. A generation retired meanwhile must not complete:
    // the provider would revoke the grant the User has since obtained under the current one.
    const refused = await deps.accountAdmission(identity.userId, identity.credentialGeneration)
    if (refused) return refused
  }
  let redirectTo: string
  try {
    ;({ redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
      request,
      userId: identity.userId,
      metadata: grantMetadata(identity),
      scope,
      props: identity,
    }))
  } catch (error) {
    if (error instanceof AuthorizationError) return authorizationErrorResponse(error, headers)
    throw error
  }
  // The provider has finished writing the grant. Leave a full KV write window
  // before the client can exchange the code and update the same record.
  await waitForGrantWriteWindow()
  return new Response(null, { status: 302, headers: { ...headers, location: redirectTo } })
}

/** The consented request as the client first sent it, for the provider to validate again. */
function storedAuthorization(request: Request, stored: AuthRequest): Request {
  const url = new URL(AUTHORIZE_PATH, request.url)
  const { resource = [] } = stored
  for (const [name, value] of [
    ['response_type', stored.responseType],
    ['client_id', stored.clientId],
    ['redirect_uri', stored.redirectUri],
    ['state', stored.state],
    ['code_challenge', stored.codeChallenge],
    ['code_challenge_method', stored.codeChallengeMethod],
    ...[resource].flat().map((value) => ['resource', value] as const),
  ] as const) {
    if (value) url.searchParams.append(name, value)
  }
  return new Request(url, { headers: request.headers })
}

async function handleConsentPost(
  request: Request,
  env: AuthorizeEnv,
  deps: AuthorizeDeps,
): Promise<Response> {
  const consent = await readConsent(env.OAUTH_KV, request)
  if (!consent) {
    return (
      localAuthorizationPage(request, 'expiredConsent', deps.consentPresentation) ??
      new Response('Invalid or expired consent', { status: 401 })
    )
  }
  const form = await request.formData().catch(() => null)
  if (!(form && sameToken(String(form.get('csrf') ?? ''), consent.csrf))) {
    return (
      localAuthorizationPage(request, 'invalidConsent', deps.consentPresentation) ??
      new Response('Invalid consent CSRF', { status: 400 })
    )
  }
  const refused = await deps.accountAdmission(
    consent.identity.userId,
    consent.identity.credentialGeneration,
  )
  if (refused) return refused
  // Best effort: KV has no atomic take, so a replay inside its visibility window
  // can complete again — for this same request, which only its PKCE holder redeems.
  await env.OAUTH_KV.delete(consent.key)
  const clear = { 'set-cookie': clearConsentCookie(new URL(request.url)) }
  if (String(form.get('consent')) !== 'yes') {
    return redirectError(consent.request, 'access_denied', 'The user denied the request', clear)
  }
  if (deps.authorizeAdmission) {
    // The client may have changed while the page was open. The App only decides on a valid
    // request, and its refusal never goes to a redirect URI the client no longer registers.
    const current = await parseRequest(
      env,
      storedAuthorization(request, consent.request),
      deps.consentPresentation,
    )
    if (current instanceof Response) return current
    if (current instanceof AuthorizationError) return authorizationErrorResponse(current, clear)
  }
  return completeAs(env, deps, consent.request, consent.scope, consent.identity, clear)
}

async function renderConsentPage(
  request: Request,
  env: AuthorizeEnv,
  oauthRequest: AuthRequest,
  scope: string[],
  identity: AttestedMcpIdentity,
  presentation?: ResolvedConsentPresentation,
): Promise<Response> {
  const client = await env.OAUTH_PROVIDER.lookupClient(oauthRequest.clientId)
  const { csrf, cookie } = await putConsent(env.OAUTH_KV, new URL(request.url), {
    identity,
    request: oauthRequest,
    scope,
  })
  return consentResponse({
    cookie,
    clientName: client?.clientName ?? '',
    clientId: oauthRequest.clientId,
    redirectUri: oauthRequest.redirectUri,
    email: identity.email ?? '',
    csrf,
    locale: consentLocale(request, presentation?.locale),
    ...(presentation ? { presentation } : {}),
  })
}

/**
 * A URL `client_id` (CIMD, self-declared) always gets the page. `skip` completes
 * only when a positive product-registration receipt is visible for the client.
 * Missing or not-yet-visible receipts show the page (fail closed). Open DCR and
 * bare `OAuthHelpers.createClient` write no receipt. `demo-loopback` is that one
 * email on loopback dev.
 */
async function completesWithoutPage(
  policy: ConsentPolicy,
  env: AuthorizeEnv,
  request: Request,
  clientId: string,
  email?: string,
): Promise<boolean> {
  if (isUrlClientId(clientId)) return false
  if (policy === 'skip') return isProductRegistered(env.OAUTH_KV, clientId)
  if (typeof policy === 'string' || policy.mode !== 'demo-loopback') return false
  const requestUrl = new URL(request.url)
  return shouldAutoApproveConsent({ env, requestUrl, email, allowEmail: policy.email })
}

/**
 * An error that names a redirect target is returned, not answered: it reaches the
 * client only after the user is authenticated (RFC 9700 §4.11.2). Others answer 400 now.
 */
async function parseRequest(
  env: AuthorizeEnv,
  request: Request,
  presentation: ResolvedConsentPresentation | undefined,
): Promise<AuthRequest | AuthorizationError | Response> {
  try {
    return await env.OAUTH_PROVIDER.parseAuthRequest(request)
  } catch (error) {
    if (error instanceof AuthorizationError) {
      if (error.redirectUri) return error
      return (
        localAuthorizationPage(request, 'invalidRequest', presentation) ??
        authorizationErrorResponse(error)
      )
    }
    if (error instanceof CimdFetchError) {
      return new Response('Client metadata document unavailable', { status: 400 })
    }
    throw error
  }
}

export async function handleAuthorize(
  request: Request,
  env: AuthorizeEnv,
  deps: AuthorizeDeps,
): Promise<Response> {
  if (request.method === 'POST') return handleConsentPost(request, env, deps)
  if (request.method !== 'GET') {
    return new Response('Method not allowed', { status: 405, headers: { allow: 'GET, POST' } })
  }
  const parsed = await parseRequest(env, request, deps.consentPresentation)
  if (parsed instanceof Response) return parsed
  const resolved = await deps.identityPort.resolve({ request, apiBaseUrl: deps.apiBaseUrl })
  if (resolved instanceof Response) return resolved
  const identity = normalizeIdentity(resolved)
  if (!identity) {
    return new Response('Identity port returned an unusable identity', { status: 500 })
  }
  // The consent and the grant carry the generation the port attested with the session, and only
  // while it is still current; the shell never substitutes a generation it reads itself.
  const refused = await deps.accountAdmission(identity.userId, identity.credentialGeneration)
  if (refused) return refused
  if (parsed instanceof AuthorizationError) return authorizationErrorResponse(parsed)
  const oauthRequest = parsed
  const scope = grantedScope(oauthRequest.scope)
  if (!scope) {
    return redirectError(oauthRequest, 'invalid_scope', 'Only the mcp scope is granted')
  }
  if (
    await completesWithoutPage(deps.consent, env, request, oauthRequest.clientId, identity.email)
  ) {
    return completeAs(env, deps, oauthRequest, scope, identity)
  }
  return renderConsentPage(request, env, oauthRequest, scope, identity, deps.consentPresentation)
}
