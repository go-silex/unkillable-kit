import { isAPIError } from 'better-auth/api'

/** Better Auth handler that answers a bare 500 instead of surfacing a non-API exception. */
export function createSafeHandler(handler: (request: Request) => Response | Promise<Response>) {
  return async (request: Request): Promise<Response> => {
    try {
      const response = await handler(request)
      if (response.status >= 500) console.error('[Better Auth] server_error_response')
      return response
    } catch (error) {
      if (isAPIError(error)) throw error
      console.error('[Better Auth] handler_exception')
      return new Response(null, { status: 500, statusText: 'Internal Server Error' })
    }
  }
}
