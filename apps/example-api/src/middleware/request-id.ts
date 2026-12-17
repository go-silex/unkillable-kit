import type { ApiKeyScope, PlatformRole } from '@kit/auth'
import type { KitBetterAuth } from '@kit/auth/factory'
import type { SessionIdentity } from '@kit/auth/hono'
import { newRequestId } from '@kit/core'
import type { RequestTrace } from '@kit/observability/server-trace'
import type { MiddlewareHandler } from 'hono'
import type { KitDb } from '../lib/db-type'

export type AppVariables = {
  requestId: string
  /** Set by `requestTracing` when trace export is configured: child spans and trace links. */
  trace?: RequestTrace
  subject?: string
  authMethod?: 'session' | 'api_key'
  /** Set by withDb middleware (Drizzle D1). */
  db?: KitDb
  /** Per-request Better Auth instance (Better Auth BA-only). */
  betterAuth?: KitBetterAuth
  /** Browser identity for the MCP ticket route, before OpenAPI validates the resume URL. */
  mcpSession?: SessionIdentity | null
  /** ADR-0003 org context (requireOrgContext). */
  orgId?: string
  orgRole?: string
  platformRole?: PlatformRole | null
  orgBypass?: boolean
  /** Org pin from Bearer sk_ (ADR-0003 D11). */
  keyOrganizationId?: string
  keyScopes?: ApiKeyScope[]
}

/** Client ids: req_ + 8–64 url-safe chars. Anything else is ignored (server mints). */
const CLIENT_REQUEST_ID = /^req_[A-Za-z0-9_-]{8,64}$/

export const requestIdMiddleware: MiddlewareHandler<{ Variables: AppVariables }> = async (
  c,
  next,
) => {
  const incoming = c.req.header('x-request-id')?.trim()
  const requestId = incoming && CLIENT_REQUEST_ID.test(incoming) ? incoming : newRequestId()
  c.set('requestId', requestId)
  c.header('x-request-id', requestId)
  await next()
}
