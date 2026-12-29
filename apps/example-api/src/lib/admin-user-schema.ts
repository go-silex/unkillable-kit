import { PLATFORM_ROLES } from '@kit/auth'
import * as z from 'zod'

const platformRole = z.enum(PLATFORM_ROLES)

export const platformRoleResponseField = platformRole.nullable()

/** Create body and impersonation permissions publish staff, then super_admin. */
export const platformRolePermissionSchema = z.enum([
  platformRole.enum.staff,
  platformRole.enum.super_admin,
])

export const adminUserSchema = z.object({
  id: z.string(),
  email: z.string(),
  name: z.string(),
  platformRole: platformRoleResponseField,
  createdAt: z.string(),
})

export type AdminUserListItem = z.infer<typeof adminUserSchema>
