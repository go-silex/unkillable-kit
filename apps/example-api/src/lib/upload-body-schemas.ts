import * as z from 'zod'

/** Public presign body. The route injects signer and subject; they are not fields here. */
export const presignBodySchema = z.object({
  filename: z.string().min(1).max(200),
  contentType: z.string().min(1).max(200),
  size: z.number().int().positive(),
})

export type PresignBody = z.infer<typeof presignBodySchema>
