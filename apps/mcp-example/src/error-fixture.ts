import { createToolCatalogue, PublicToolError } from '@kit/mcp'
import * as z from 'zod'

/** A synthetic tool that fails in each way a real one can, against `upstream`. */
export function createErrorCatalogue(upstream: string) {
  return createToolCatalogue([
    {
      name: 'fail',
      description: 'Fails as asked',
      input: z.object({
        failure: z.enum(['authorization', 'configuration', 'dropped', 'unavailable', 'exception']),
      }),
      execute: async (input) => {
        const { failure } = input as { failure: string }
        if (failure === 'authorization') throw new PublicToolError('UNAUTHORIZED')
        if (failure === 'configuration') throw new PublicToolError('BAD_CONFIG')
        if (failure === 'exception') throw new Error('private-internal-marker')
        let response: Response
        try {
          response = await fetch(`${upstream}/${failure}`, { method: 'POST' })
        } catch {
          throw new PublicToolError('UNREACHABLE')
        }
        if (response.status >= 500) throw new PublicToolError('UNAVAILABLE')
        return { ok: true }
      },
    },
  ])
}
