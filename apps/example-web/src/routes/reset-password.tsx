import { ResetPasswordForm } from '@kit/auth/react'
import { Button } from '@kit/ui'
import { useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate, useSearch } from '@tanstack/react-router'
import { useEffect, useRef, useState } from 'react'
import { authFormNotify } from '../components/auth-form-notify'
import { AuthPage } from '../components/auth-page'
import { apiErrorToMessage, apiFetch, HttpError } from '../lib/api'
import { defaultHomePath, fetchMe, meQueryKey } from '../lib/auth'
import { useLocale } from '../lib/locale'
import { safePostAuthPath } from '../lib/safe-return-path'

/**
 * Complete password reset with the token from the emailed link.
 * Token is captured into state then stripped from the URL (history/replace).
 * Form lives in `@kit/auth/react`; post-success navigation stays in the app.
 */
export function ResetPasswordPage() {
  const { m } = useLocale()
  const navigate = useNavigate()
  const search = useSearch({ from: '/reset-password' })
  const client = useQueryClient()
  const stripped = useRef(false)
  const [token, setToken] = useState(() => search.token?.trim() ?? '')
  const [nextPath, setNextPath] = useState(() => safePostAuthPath(search.next) ?? '')
  const [linkError, setLinkError] = useState(() => search.error?.trim() || undefined)

  useEffect(() => {
    if (stripped.current) return
    const t = search.token?.trim() ?? ''
    const err = search.error?.trim()
    const next = safePostAuthPath(search.next)
    if (t && t !== token) setToken(t)
    if (next) setNextPath(next)
    if (err) setLinkError(err)
    if (search.token || search.error || search.next) {
      stripped.current = true
      void navigate({
        to: '/reset-password',
        search: { token: undefined, error: undefined, next: undefined },
        replace: true,
      })
    }
  }, [search.token, search.error, search.next, navigate, token])

  const afterReset = async () => {
    const preferred = safePostAuthPath(nextPath)
    if (preferred?.startsWith('/invite/accept')) {
      window.location.assign(preferred)
      return
    }
    try {
      const me = await client.fetchQuery({ queryKey: meQueryKey, queryFn: fetchMe, staleTime: 0 })
      const home = preferred === '/app' || preferred === '/admin' ? preferred : defaultHomePath(me)
      await navigate({ to: home })
    } catch {
      await navigate({ to: '/login' })
    }
  }

  return (
    <AuthPage title={m.resetPasswordTitle} description={m.resetPasswordDesc} showName>
      {linkError || !token ? (
        <div className="flex flex-col gap-4 text-center">
          <p className="text-sm text-muted-foreground">
            {linkError ? m.resetPasswordInvalidLink : m.resetPasswordMissingToken}
          </p>
          <Button variant="outline" nativeButton={false} render={<Link to="/forgot-password" />}>
            {m.forgotPassword}
          </Button>
          <Button variant="ghost" nativeButton={false} render={<Link to="/login" />}>
            {m.backToLogin}
          </Button>
        </div>
      ) : (
        <ResetPasswordForm
          fetch={apiFetch}
          copy={m}
          token={token}
          fallbackError={(error) => {
            if (
              error instanceof HttpError &&
              error.status === 400 &&
              error.upstreamCode === 'INVALID_TOKEN'
            ) {
              setLinkError(error.upstreamCode)
              return m.resetPasswordInvalidLink
            }
            return apiErrorToMessage(error, m)
          }}
          notify={authFormNotify}
          onSuccess={() => void afterReset()}
          loginLink={
            <Button
              variant="ghost"
              className="w-full"
              nativeButton={false}
              render={<Link to="/login" />}
            >
              {m.backToLogin}
            </Button>
          }
        />
      )}
    </AuthPage>
  )
}
