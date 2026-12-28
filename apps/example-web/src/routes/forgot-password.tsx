import { ForgotPasswordForm } from '@kit/auth/react'
import { buttonVariants, cn } from '@kit/ui'
import { Link } from '@tanstack/react-router'
import { authFormNotify } from '../components/auth-form-notify'
import { AuthPage } from '../components/auth-page'
import { profileErrorMessage } from '../lib/account-errors'
import { apiFetch } from '../lib/api'
import { useLocale } from '../lib/locale'

/**
 * Forgot-password UI — Better Auth request-password-reset (enumeration-safe).
 * Form lives in `@kit/auth/react`; this page owns chrome, i18n, and routing.
 */
export function ForgotPasswordPage() {
  const { m } = useLocale()

  return (
    <AuthPage title={m.forgotTitle} description={m.forgotDesc} showName>
      <ForgotPasswordForm
        fetch={apiFetch}
        copy={m}
        resetRedirectTo={`${window.location.origin}/reset-password`}
        rateLimitedDescription={(e) => profileErrorMessage(e, m)}
        notify={authFormNotify}
        loginLink={
          <Link to="/login" className={cn(buttonVariants({ variant: 'ghost' }), 'w-full')}>
            {m.backToLogin}
          </Link>
        }
      />
    </AuthPage>
  )
}
