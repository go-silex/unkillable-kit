import * as z from 'zod'

export const auditEventSchema = z.object({
  id: z.string(),
  createdAt: z.number(),
  actorUserId: z.string().nullable(),
  action: z.string(),
  targetType: z.string().optional(),
  targetId: z.string().optional(),
  orgId: z.string().nullable().optional(),
  ip: z.string().nullable().optional(),
  meta: z.record(z.string(), z.unknown()).optional(),
})

export type ListedAuditEvent = z.infer<typeof auditEventSchema>
