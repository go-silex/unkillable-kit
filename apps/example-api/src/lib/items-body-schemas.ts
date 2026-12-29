import * as z from 'zod'

export const createItemBodySchema = z.object({
  code: z
    .string()
    .min(1)
    .max(64)
    // Ranges, not /i: OpenAPI copies the regex source and keeps flags.
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/, 'code must be alphanumeric with _-'),
  label: z.string().min(1).max(200),
  description: z.string().max(2000).optional(),
  active: z.boolean().optional(),
})
export type CreateItemInput = z.infer<typeof createItemBodySchema>

export const updateItemBodySchema = z.object({
  label: z.string().min(1).max(200).optional(),
  description: z.string().max(2000).optional(),
  active: z.boolean().optional(),
})
export type UpdateItemInput = z.infer<typeof updateItemBodySchema>
