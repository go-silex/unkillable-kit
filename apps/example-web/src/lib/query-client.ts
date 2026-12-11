import { MutationCache, QueryCache, QueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { apiErrorToMessage, HttpError, StalePrincipalError } from './api'
import {
  isUnauthorized,
  type MeResponse,
  meQueryKey,
  onSessionQuerySuccess,
  onSessionUnauthorized,
} from './auth'
import { defaultLocale, t } from './i18n'
import { onIdentityReadError } from './impersonation'

export function createAppQueryClient(): QueryClient {
  const queryClient = new QueryClient({
    queryCache: new QueryCache({
      onSuccess: (_data, query) => onSessionQuerySuccess(queryClient, query),
      onError: (error, query) => {
        if (query.queryKey[0] === meQueryKey[0]) onIdentityReadError(queryClient, error)
        else onSessionUnauthorized(queryClient, error, query)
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
        // Login reuses the confirmed anonymous principal instead of immediately reading me again.
        retryOnMount: (query) =>
          !(
            query.state.error instanceof StalePrincipalError ||
            queryClient.getQueryData<MeResponse>(meQueryKey)?.organizationRepresentation?.session
          ) &&
          (query.queryKey[0] !== meQueryKey[0] || !isUnauthorized(query.state.error)),
        retry: (failureCount, error) => {
          const me = queryClient.getQueryData<MeResponse>(meQueryKey)
          if (
            me?.organizationRepresentation?.session ||
            error instanceof StalePrincipalError ||
            (error instanceof HttpError && (error.status === 401 || error.status === 403))
          ) {
            return false
          }
          return failureCount < 1
        },
      },
    },
  })
  return queryClient
}
