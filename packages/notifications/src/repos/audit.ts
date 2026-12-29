import { AppError } from '@kit/core'
import { sql } from 'drizzle-orm'
import * as z from 'zod'
import type { Selector } from '../types'
import type { AuditRow } from './types'
import { epochMsSchema, identitySchema, parseRepositoryInput, rowIdSchema } from './validation'

export const scopeSchema = z.discriminatedUnion('level', [
  z.strictObject({ level: z.literal('deployment') }),
  z.strictObject({ level: z.literal('organization'), orgId: identitySchema }),
  z.strictObject({ level: z.literal('user'), userId: identitySchema }),
])
export type RuleScope = Readonly<z.infer<typeof scopeSchema>>
const auditSchema = z.strictObject({
  id: identitySchema,
  actorUserId: identitySchema,
  orgId: identitySchema.nullable(),
  targetId: rowIdSchema,
  action: z.string(),
  meta: z.record(z.string(), z.json()),
  createdAt: epochMsSchema,
})

export function checkedAudit(
  value: unknown,
  orgId: string | null,
  targetId: string,
  action: string,
): AuditRow {
  const audit = parseRepositoryInput(auditSchema, value)
  if (audit.orgId !== orgId || audit.targetId !== targetId || audit.action !== action) {
    throw AppError.validation('Invalid notification audit')
  }
  return audit
}

export function ruleAudit(
  value: unknown,
  scope: RuleScope,
  targetId: string,
  action: string,
): AuditRow | undefined {
  if (scope.level === 'user') {
    if (value !== undefined) throw AppError.validation('User rule cannot be audited')
    return undefined
  }
  return checkedAudit(value, scope.level === 'organization' ? scope.orgId : null, targetId, action)
}

/** Fixed audit_events projection. Callers supply the target literal, id column and metadata SQL. */
export function auditColumns<TType, TId, TMeta>(
  audit: AuditRow,
  targetType: TType,
  targetId: TId,
  metaJson: TMeta,
) {
  return {
    id: sql<string>`${audit.id}`.as('id'),
    createdAt: sql<number>`${audit.createdAt}`.as('created_at'),
    actorUserId: sql<string>`${audit.actorUserId}`.as('actor_user_id'),
    action: sql<string>`${audit.action}`.as('action'),
    targetType,
    targetId,
    orgId: sql<string | null>`${audit.orgId}`.as('org_id'),
    ip: sql<string | null>`null`.as('ip'),
    metaJson,
  }
}

export function selectorValue(selector: Selector): string {
  return selector.kind === 'all' ? '*' : selector.value
}
export function selectorFrom(kind: string, value: string): Selector {
  if (kind === 'all') return { kind: 'all' }
  return { kind: kind as 'type' | 'category', value }
}
