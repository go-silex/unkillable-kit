import { AppError } from '@kit/core'
import type { Context, Env } from 'hono'
import type { PlatformRole } from '../org-roles'
import type { ImpersonationSession } from '../repos/impersonation'
import type { ApiKeyScope } from '../require-auth'
import type {
  Delegation,
  HostedIdentity,
  Identity,
  ImpersonationPermissions,
  Profile,
} from '../snapshot/core-rows'
import type { AdmittedOrganization } from './request-policy'
import type { Stage } from './request-state'

type AdmittedIdentity =
  | Readonly<{ method: 'session'; subject: string; sessionId: string }>
  | Readonly<{
      method: 'api_key'
      subject: string
      organizationId: string
      scopes: readonly ApiKeyScope[]
      /** The `api_keys` row ID of the presented key, on REST and hosted MCP key dispatch alike. */
      keyId: string
    }>
  | Omit<HostedIdentity, 'credentialGeneration'>

export type AdmittedView = Readonly<{
  identity?: AdmittedIdentity
  delegation?: Readonly<{
    id: string
    organizationId: string
    mode: ImpersonationSession['mode']
    startedAt: number
    actor: Readonly<{ subject: string; sessionId: string }>
    recovery: boolean
    actorProfile: Profile | null
    targetProfile: Profile | null
    representation?: Readonly<{ appId: string; expiresAt: number; active: boolean }>
  }>
  impersonationPermissions?: ImpersonationPermissions
  organizationRepresentationEnabled?: boolean
  platformRole?: PlatformRole | null
  organization?: AdmittedOrganization
}>

type Projection = {
  Variables: {
    subject?: string
    sessionId?: string
    authMethod?: 'session' | 'api_key' | 'mcp'
    keyOrganizationId?: string
    keyScopes?: ApiKeyScope[]
    requestId?: string
    orgId?: string
    orgRole?: string
    orgBypass?: boolean
    platformRole?: PlatformRole | null
  }
}

export const EMPTY_VIEW: AdmittedView = Object.freeze({})

function projectVariables<E extends Env>(
  c: Context<E>,
  identity: AdmittedIdentity,
  platformRole: PlatformRole | null | undefined,
  organization: AdmittedOrganization | undefined,
) {
  const out = c as unknown as Context<Projection>
  out.set('subject', identity.subject)
  out.set('authMethod', identity.method)
  out.set('platformRole', platformRole ?? null)
  if (identity.method === 'session') out.set('sessionId', identity.sessionId)
  if (identity.method === 'api_key') {
    out.set('keyOrganizationId', identity.organizationId)
    out.set('keyScopes', [...identity.scopes])
  }
  if (organization) {
    out.set('orgId', organization.id)
    out.set('orgRole', organization.role ?? undefined)
    out.set('orgBypass', organization.bypass)
  }
}

function projectHostedIdentity(
  identity: HostedIdentity,
): Omit<HostedIdentity, 'credentialGeneration'> {
  const { credentialGeneration: _, ...admitted } = identity
  return Object.freeze(admitted)
}

function projectDelegation(delegation: Delegation, recovery: boolean) {
  const { row, actor, actorProfile, targetProfile, representation } = delegation
  return Object.freeze({
    id: row.id,
    organizationId: row.organizationId,
    mode: row.mode,
    startedAt: row.createdAt,
    actor: Object.freeze({ subject: actor.subject, sessionId: actor.sessionId }),
    recovery,
    actorProfile,
    targetProfile,
    ...(representation
      ? {
          representation: Object.freeze({
            appId: representation.appId,
            expiresAt: representation.expiresAt,
            active: delegation.eligible,
          }),
        }
      : {}),
  })
}

function projectIdentity(
  identified: Identity,
  representedSubject: string | undefined,
): AdmittedIdentity {
  return identified.method === 'session'
    ? Object.freeze({
        method: 'session',
        subject: representedSubject ?? identified.subject,
        sessionId: identified.sessionId,
      })
    : identified.method === 'mcp'
      ? projectHostedIdentity(identified)
      : Object.freeze({
          method: 'api_key',
          subject: identified.subject,
          organizationId: identified.organizationId,
          scopes: identified.scopes,
          keyId: identified.keyId,
        })
}

export function project<E extends Env>(
  c: Context<E>,
  stage: Stage,
  organization?: AdmittedOrganization,
) {
  const { state, snapshot, delegationMode, platformRole } = stage
  const delegation = delegationMode ? snapshot.delegation : null
  if (!snapshot.identity) throw AppError.unauthorized()
  const identity = projectIdentity(snapshot.identity, delegation?.row.subjectUserId)
  const permissions = delegation?.representation ? null : snapshot.impersonationPermissions
  if (organization?.bypass && !state.view.organization?.bypass) {
    console.info(
      JSON.stringify({
        level: 'info',
        msg: 'super_admin_org_bypass',
        action: ['GET', 'HEAD', 'OPTIONS'].includes(c.req.method) ? 'read' : 'write',
        actor: identity.subject,
        orgId: organization.id,
        requestId: (c as unknown as Context<Projection>).get('requestId'),
      }),
    )
  }
  projectVariables(c, identity, platformRole, organization)
  state.view = Object.freeze({
    ...state.view,
    identity,
    ...(delegation
      ? { delegation: projectDelegation(delegation, delegationMode === 'recovery') }
      : {}),
    ...(permissions ? { impersonationPermissions: permissions } : {}),
    ...(snapshot.organizationRepresentationEnabled !== undefined
      ? { organizationRepresentationEnabled: snapshot.organizationRepresentationEnabled }
      : {}),
    ...(platformRole !== undefined ? { platformRole } : {}),
    ...(organization ? { organization } : {}),
  })
}
