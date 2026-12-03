import { createRoute, OpenAPIHono } from '@hono/zod-openapi'
import { parseBearer } from '@kit/auth'
import { attestRequestSession, authorizeHostedPrincipal } from '@kit/auth/snapshot'
import { AppError } from '@kit/core'
import { createMiddleware } from 'hono/factory'
import * as z from 'zod'
import {
  authErrorResponses,
  errorResponse,
  invalidRequest,
  validationErrorResponse,
} from '../lib/openapi'
import { corsAllowlist } from '../lib/session-env'
import { authorization } from '../middleware/authorization'
import {
  isAllowedMcpResumeUrl,
  mintIdentityTicket,
  redeemIdentityTicket,
} from '../services/mcp-identity-ticket'
import type { AppEnv } from '../types'

export const mcpIdentityRoutes = new OpenAPIHono<AppEnv>()

const ticketQuery = z.object({
  resume: z.string().min(1),
})

const redeemBody = z.object({
  ticket: z.string().min(8),
})

const redeemResponse = z.object({
  userId: z.string(),
  email: z.string().optional(),
  credentialGeneration: z.number().int().min(0),
  requestId: z.string(),
})

const browserSession = createMiddleware<AppEnv>(async (c, next) => {
  const session = await authorization.session(c)
  if (!session && parseBearer(c.req.header('authorization'))) throw AppError.unauthorized()
  c.set('mcpSession', session)
  await next()
})

const startTicket = createRoute({
  method: 'get',
  path: '/api/mcp-identity/ticket',
  tags: ['mcp-identity'],
  summary: 'Mint a one-time MCP identity ticket and resume authorize',
  description:
    'Session cookie only. Missing session redirects to the SPA login. The ticket is not an MCP access token.',
  middleware: [browserSession] as const,
  request: { query: ticketQuery },
  responses: {
    302: { description: 'Redirect to MCP authorize with ticket, or to /login' },
    503: errorResponse('Authorization unavailable'),
    ...validationErrorResponse,
    ...authErrorResponses,
  },
})

mcpIdentityRoutes.openapi(startTicket, async (c) => {
  const resume = isAllowedMcpResumeUrl(c.req.valid('query').resume)
  if (!resume) {
    throw AppError.fieldErrors('Invalid MCP resume URL', {
      resume: ['Must be a loopback http(s) /authorize URL'],
    })
  }

  const session = c.get('mcpSession')
  if (!session) {
    const web = corsAllowlist(c.env)[0] ?? 'http://127.0.0.1:5173'
    const login = new URL('/login', web)
    login.searchParams.set('next', `/mcp-oauth/resume?r=${encodeURIComponent(resume.toString())}`)
    return c.redirect(login.toString(), 302)
  }

  // The ticket carries the generation read by the statement that finds this same session live,
  // never one read afterwards: MCP authorize binds the grant to it.
  const auth = c.get('betterAuth')
  if (!auth) throw new AppError('INTERNAL_ERROR', 'Authorization unavailable', 503)
  const attested = await attestRequestSession({ db: c.env.DB, headers: c.req.raw.headers, auth })
  if (attested?.sessionId !== session.sessionId || attested.subject !== session.subject) {
    throw AppError.unauthorized()
  }

  const ticket = await mintIdentityTicket({
    userId: attested.subject,
    credentialGeneration: attested.credentialGeneration,
    ...(attested.email ? { email: attested.email } : {}),
  })
  resume.searchParams.set('mcp_identity_ticket', ticket)
  return c.redirect(resume.toString(), 302)
})

const redeemTicket = createRoute({
  method: 'post',
  path: '/api/mcp-identity/ticket/redeem',
  tags: ['mcp-identity'],
  summary: 'Consume a one-time MCP identity ticket',
  request: {
    body: { content: { 'application/json': { schema: redeemBody } }, required: true },
  },
  responses: {
    200: {
      description: 'Human identity for MCP authorize — ticket is spent',
      content: { 'application/json': { schema: redeemResponse } },
    },
    ...validationErrorResponse,
    ...authErrorResponses,
  },
})

mcpIdentityRoutes.openapi(
  redeemTicket,
  async (c) => {
    const { ticket } = c.req.valid('json')
    const identity = await redeemIdentityTicket(ticket)
    if (!identity) {
      throw AppError.unauthorized('Invalid or expired identity ticket')
    }
    const account = await authorizeHostedPrincipal({
      db: c.env.DB,
      principal: { userId: identity.userId, credentialGeneration: identity.credentialGeneration },
    })
    if (account.status !== 'allowed') {
      throw AppError.unauthorized('Invalid or expired identity ticket')
    }
    return c.json({
      userId: identity.userId,
      ...(identity.email ? { email: identity.email } : {}),
      credentialGeneration: identity.credentialGeneration,
      requestId: c.get('requestId'),
    })
  },
  invalidRequest('Invalid identity ticket payload'),
)
