import { MutationCache, QueryCache, QueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { apiErrorToMessage, HttpError } from './api'
import { isUnauthorized, onSessionUnauthorized } from './auth'
import { defaultLocale, t } from './i18n'

export function createAppQueryClient(): QueryClient {
  const queryClient = new QueryClient({
    queryCache: new QueryCache({
      onError: (error, query) => {
        onSessionUnauthorized(queryClient, error, query.queryKey)
      },
    }),
    mutationCache: new MutationCache({
      onError: (error, _vars, _ctx, mutation) => {
        onSessionUnauthorized(queryClient, error)
        // Skip toast when mutation already defines onError (avoids double toasts).
        if (mutation.options.onError) return
        // Catalog map for ErrorCode (default locale; local mutation onError usually wins).
        toast.error(apiErrorToMessage(error, t(defaultLocale)))
      },
    }),
    defaultOptions: {
      queries: {
        staleTime: 10_000,
        refetchOnWindowFocus: true,
        // Remounts (including login's /api/me observer) reuse a known 401.
        retryOnMount: (query) => !isUnauthorized(query.state.error),
        retry: (failureCount, error) => {
          if (error instanceof HttpError && (error.status === 401 || error.status === 403)) {
            return false
          }
          return failureCount < 1
        },
      },
    },
  })
  return queryClient
}
