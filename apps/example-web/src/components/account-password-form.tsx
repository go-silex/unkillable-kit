import { ChangePasswordForm } from '@kit/auth/react'
import { apiErrorToMessage, apiFetch } from '../lib/api'
import { useLocale } from '../lib/locale'
import { authFormNotify } from './auth-form-notify'

export function AccountPasswordForm() {
  const { m } = useLocale()
  return (
    <ChangePasswordForm
      fetch={apiFetch}
      copy={m}
      fallbackError={(err) => apiErrorToMessage(err, m)}
      notify={authFormNotify}
    />
  )
}
