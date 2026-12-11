import { AppError } from '@kit/core'
import { createDb, type KitD1Database } from '@kit/db'
import type { Context, Env, Hono, MiddlewareHandler, Next } from 'hono'
import type { BetterAuthLike } from '../better-auth-port'
import { accessAllows, type ModuleOp } from '../module-grants'
import {
  type OrgCapability,
  type OrgRoleKey,
  type PlatformRole,
  roleAtLeast,
  roleHasCapability,
} from '../org-roles'
import { renewOrganizationRepresentation } from '../repos/organization-representation'
import { isIdentifier, type SessionIdentity, unavailable } from '../snapshot/core-rows'
import { declaredHeaderName, handlerOf, hostedRoutes, type Routes } from './hosted-routes'
import {
  type AdmittedOrganization,
  admitOrganization,
  type ImpersonationPolicy,
  type KeyScopePolicy,
  MODULE_DENIAL,
  type OrgContextOpts,
} from './request-policy'
import { type AdmittedView, project } from './request-projection'
import { createRequestState, type Stage } from './request-state'

export type { AdmittedView } from './request-projection'

export type RequestAuthorizationOptions<E extends Env> = Readonly<{
  db: (c: Context<E>) => KitD1Database
  auth: (c: Context<E>) => BetterAuthLike | undefined
  modules?: true
  keyScope?: KeyScopePolicy
  impersonation?: ImpersonationPolicy<E>
}>

export type RequestAuthorization<E extends Env> = Readonly<{
  requireAuth: MiddlewareHandler<E>
  requireSession: MiddlewareHandler<E>
  requireOrgContext(opts?: OrgContextOpts<E>): MiddlewareHandler<E>
  requireOrgRole(minimum: OrgRoleKey): MiddlewareHandler<E>
  requireOrgCapability(capability: OrgCapability): MiddlewareHandler<E>
  requirePlatformRole(...roles: PlatformRole[]): MiddlewareHandler<E>
  requireModule(id: string, op?: ModuleOp): MiddlewareHandler<E>
  betterAuthMount: MiddlewareHandler<E>
  session(c: Context<E>): Promise<SessionIdentity | null>
  view(c: Context<E>): AdmittedView
  /** Call after all Kit guards and App business policy admit an intentional interactive read. */
  markInteractiveOrganizationRead(c: Context<E>): void
  middleware(app: Pick<Hono<E>, 'routes'>, register: () => void): void
  hosted(app: Pick<Hono<E>, 'routes'>, register: () => void, opts?: HostedOperationOptions): void
}>

const SPECULATIVE_READ = /\b(?:prefetch|prerender)\b/i

type HostedOperationOptions = Readonly<{
  platformRole?: true
  /** Product header names a hosted dispatch may carry to these handlers; Kit-owned names are refused. */
  headers?: readonly string[]
}>

/** The first Kit guard loads the fixed core for the current routing context. */
export function createRequestAuthorization<E extends Env>(
  options: RequestAuthorizationOptions<E>,
): RequestAuthorization<E> {
  const routes: Routes = {
    guards: new WeakMap(),
    middleware: new WeakSet(),
    declared: new WeakMap(),
  }

  const appId = options.impersonation?.organizationRepresentation?.appId
  if (options.impersonation?.organizationRepresentation && !isIdentifier(appId))
    throw new TypeError('Organization representation requires a stable App ID')
  const { authenticate, betterAuthMount, view } = createRequestState(options, routes, appId)
  const interactions = appId ? new WeakMap<Context<E>, { marked: boolean }>() : undefined

  async function withInteraction(c: Context<E>, stage: Stage, next: Next) {
    const row = stage.snapshot.delegation?.row
    if (!(appId && interactions && row) || interactions.has(c)) return next()
    const activity = { marked: false }
    interactions.set(c, activity)
    await next()
    if (!activity.marked) return
    const response = c.res
    if (
      !(response.ok || response.status === 304) ||
      SPECULATIVE_READ.test(c.req.header('sec-purpose') ?? '') ||
      SPECULATIVE_READ.test(c.req.header('purpose') ?? '')
    )
      return
    try {
      await renewOrganizationRepresentation(createDb(options.db(c), {}), {
        appId,
        sessionId: row.sessionId,
        expectedId: row.id,
      })
    } catch {
      throw unavailable()
    }
  }

  type Check = (c: Context<E>, stage: Stage) => AdmittedOrganization | null
  type GuardOptions = Readonly<{
    orgOpts?: OrgContextOpts<E>
    organization?: true
    sessionOnly?: true
  }>
  function guard(check?: Check, opts: GuardOptions = {}): MiddlewareHandler<E> {
    const kind = opts.organization ? 'organization' : 'identity'
    const middleware: MiddlewareHandler<E> = async (c, next) => {
      const stage = await authenticate(c, {
        mode: opts.organization ? 'organization' : 'guard',
        choose: opts.orgOpts?.organizationId,
        runningGuard: middleware,
        sessionOnly: opts.sessionOnly,
      })
      const org = check?.(c, stage)
      if (!stage.pending) project(c, stage, org ?? undefined)
      if (org && stage.delegationMode === 'interactive') await withInteraction(c, stage, next)
      else await next()
    }
    routes.guards.set(middleware, kind)
    return middleware
  }

  function organization(c: Context<E>, stage: Stage, opts: OrgContextOpts<E> = {}) {
    if (
      stage.delegationMode === 'recovery' ||
      (stage.state.claim && stage.state.claim.organizationId === undefined)
    ) {
      throw AppError.forbidden('Organization context required')
    }
    return admitOrganization({
      id: stage.selection,
      snapshot: stage.snapshot,
      method: c.req.method,
      allowSuperAdmin: opts.allowSuperAdmin,
      allowSuperAdminWrite: opts.allowSuperAdminWrite,
      platformRole:
        !(stage.state.claim || stage.delegationMode) &&
        stage.snapshot.identity?.method === 'session'
          ? (stage.platformRole ?? null)
          : null,
    })
  }

  routes.guards.set(betterAuthMount, 'identity')

  const authorization: RequestAuthorization<E> = Object.freeze({
    requireAuth: guard(),
    requireSession: guard(
      (_c, stage) => {
        if (stage.snapshot.identity?.method !== 'session')
          throw AppError.forbidden('This route requires a session cookie')
        return null
      },
      { sessionOnly: true },
    ),
    requireOrgContext(opts: OrgContextOpts<E> = {}) {
      const policy = { ...opts }
      return guard((c, stage) => organization(c, stage, policy), {
        orgOpts: policy,
        organization: true,
      })
    },
    requireOrgRole(minimum: OrgRoleKey) {
      return guard(
        (c, stage) => {
          const org = stage.state.view.organization ?? organization(c, stage)
          if (!(org.bypass || (org.role && roleAtLeast(org.role, minimum))))
            throw AppError.forbidden('Insufficient organization role')
          return org
        },
        { organization: true },
      )
    },
    requireOrgCapability(capability: OrgCapability) {
      return guard(
        (c, stage) => {
          const org = stage.state.view.organization ?? organization(c, stage)
          if (org.bypass && capability === 'delete_org') {
            throw AppError.forbidden('Super admin cannot delete organization via break-glass')
          }
          if (!(org.bypass || (org.role && roleHasCapability(org.role, capability))))
            throw AppError.forbidden('Insufficient organization capability')
          return org
        },
        { organization: true },
      )
    },
    requirePlatformRole(...roles: PlatformRole[]) {
      return guard((_c, stage) => {
        const role = stage.platformRole
        if (!(role && roles.includes(role))) throw AppError.forbidden('Platform role required')
        return null
      })
    },
    requireModule(id: string, op: ModuleOp = 'read') {
      if (!options.modules) throw new TypeError('Module guards require modules: true')
      return guard(
        (c, stage) => {
          const org = stage.state.view.organization ?? organization(c, stage)
          if (op === 'write' && stage.snapshot.delegation?.representation)
            throw AppError.forbidden('Organization representation is read-only')
          const module = org.modules === 'disabled' ? undefined : org.modules.get(id)
          if (!module?.available) throw AppError.notFound(MODULE_DENIAL.notAvailable)
          if (!(org.bypass || accessAllows(module.access, op)))
            throw AppError.forbidden(MODULE_DENIAL.insufficientGrant)
          return org
        },
        { organization: true },
      )
    },
    betterAuthMount,
    async session(c: Context<E>) {
      // A key is not a session: answer null without judging its route scope.
      const { snapshot, delegationMode } = await authenticate(c, {
        mode: 'helper',
        sessionOnly: true,
      })
      return !delegationMode && snapshot.identity?.method === 'session' ? snapshot.identity : null
    },
    view,
    markInteractiveOrganizationRead(c: Context<E>) {
      const activity = interactions?.get(c)
      if (activity) activity.marked = true
    },
    middleware(app: Pick<Hono<E>, 'routes'>, register: () => void) {
      const start = app.routes.length
      register()
      for (const route of app.routes.slice(start)) {
        if (!routes.guards.has(handlerOf(route))) routes.middleware.add(route)
      }
    },
    hosted(app: Pick<Hono<E>, 'routes'>, register: () => void, opts?: HostedOperationOptions) {
      const names = opts?.headers ?? []
      if (!Array.isArray(names)) throw new TypeError('Hosted headers must be an array of names')
      const declaration = Object.freeze({
        app,
        platformRole: opts?.platformRole === true,
        headers: new Set(names.map(declaredHeaderName)),
      })
      const start = app.routes.length
      register()
      for (const route of app.routes.slice(start)) {
        if (!routes.guards.has(handlerOf(route))) {
          routes.declared.set(route, declaration)
        }
      }
    },
  })
  hostedRoutes.set(authorization, routes)
  return authorization
}
