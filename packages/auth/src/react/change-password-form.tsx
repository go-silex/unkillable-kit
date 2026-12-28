import { Button, FieldGroup, FieldLabel } from '@kit/ui'
import { useForm } from '@tanstack/react-form'
import { useState } from 'react'
import { AUTH_CHANGE_PASSWORD_PATH, changePasswordSchema } from '../password-schemas'
import { changePasswordErrorMessage } from './errors'
import { type AuthFormFetch, type AuthFormNotify, silentNotify } from './notify'
import { PasswordField } from './password-field'

export type ChangePasswordCopy = {
  errValidation: string
  showPasswordLabel: string
  hidePasswordLabel: string
  changePasswordCurrent: string
  changePasswordNew: string
  changePasswordConfirm: string
  changePasswordSubmit: string
  changePasswordSuccess: string
  changePasswordWrong: string
  changePasswordReauth: string
  changePasswordRevokeOthers: string
  changePasswordTooShort: string
  changePasswordMismatch: string
  changePasswordCurrentRequired: string
  errRateLimited: string
  loading: string
  error: string
}

export function ChangePasswordForm({
  fetch: authFetch,
  copy,
  notify = silentNotify,
  fallbackError,
}: {
  fetch: AuthFormFetch
  copy: ChangePasswordCopy
  notify?: AuthFormNotify
  fallbackError?: (err: unknown) => string
}) {
  const [revokeOtherSessions, setRevokeOtherSessions] = useState(true)
  const form = useForm({
    defaultValues: { currentPassword: '', newPassword: '', confirm: '' },
    validators: {
      onSubmit: ({ value }) => {
        const parsed = changePasswordSchema.safeParse(value)
        if (parsed.success) return
        const flat = parsed.error.flatten().fieldErrors
        return {
          form: copy.errValidation,
          fields: {
            currentPassword: flat.currentPassword?.[0]
              ? copy.changePasswordCurrentRequired
              : undefined,
            newPassword: flat.newPassword?.[0] ? copy.changePasswordTooShort : undefined,
            confirm: flat.confirm?.[0] ? copy.changePasswordMismatch : undefined,
          },
        }
      },
    },
    onSubmit: async ({ value, formApi }) => {
      try {
        await authFetch(AUTH_CHANGE_PASSWORD_PATH, {
          method: 'POST',
          body: JSON.stringify({
            currentPassword: value.currentPassword,
            newPassword: value.newPassword,
            revokeOtherSessions,
          }),
        })
        notify.success(copy.changePasswordSuccess)
        formApi.reset()
        setRevokeOtherSessions(true)
      } catch (e) {
        notify.error(
          copy.error,
          changePasswordErrorMessage(e, copy, fallbackError ?? (() => copy.error)),
        )
        formApi.setFieldValue('newPassword', '')
        formApi.setFieldValue('confirm', '')
      }
    },
  })

  const passwordFields = [
    ['currentPassword', copy.changePasswordCurrent, 'current-password'],
    ['newPassword', copy.changePasswordNew, 'new-password'],
    ['confirm', copy.changePasswordConfirm, 'new-password'],
  ] as const

  return (
    <form
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault()
        e.stopPropagation()
        void form.handleSubmit()
      }}
    >
      <FieldGroup>
        {passwordFields.map(([name, label, autoComplete]) => (
          <form.Field key={name} name={name}>
            {(field) => (
              <PasswordField
                name={field.name}
                label={<FieldLabel htmlFor={field.name}>{label}</FieldLabel>}
                showPasswordLabel={copy.showPasswordLabel}
                hidePasswordLabel={copy.hidePasswordLabel}
                autoComplete={autoComplete}
                value={field.state.value}
                onBlur={field.handleBlur}
                onChange={field.handleChange}
                error={field.state.meta.errors[0]}
                markFieldInvalid
              />
            )}
          </form.Field>
        ))}
      </FieldGroup>
      <label className="flex cursor-pointer items-center gap-2 text-sm">
        <input
          type="checkbox"
          className="size-4 accent-primary"
          checked={revokeOtherSessions}
          onChange={(ev) => setRevokeOtherSessions(ev.target.checked)}
        />
        <span>{copy.changePasswordRevokeOthers}</span>
      </label>
      <form.Subscribe selector={(s) => s.isSubmitting}>
        {(isSubmitting) => (
          <Button type="submit" size="sm" disabled={isSubmitting}>
            {isSubmitting ? copy.loading : copy.changePasswordSubmit}
          </Button>
        )}
      </form.Subscribe>
    </form>
  )
}
