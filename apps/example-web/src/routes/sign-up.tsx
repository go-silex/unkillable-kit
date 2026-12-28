import { PasswordField } from '@kit/auth/react'
import { Button, Field, FieldError, FieldGroup, FieldLabel, Input } from '@kit/ui'
import { useForm } from '@tanstack/react-form'
import { useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate, useSearch } from '@tanstack/react-router'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { AuthPage } from '../components/auth-page'
import { profileErrorMessage, signupErrorMessage } from '../lib/account-errors'
import { apiFetch } from '../lib/api'
import {
  dropPrincipalCache,
  fetchMe,
  isUnauthorized,
  type MeResponse,
  meQueryKey,
  postAuthTarget,
  useMe,
} from '../lib/auth'
import { useLocale } from '../lib/locale'
import { signupSchema } from '../lib/schemas'

/**
 * Public email sign-up — mounted only when `/health.allowPublicSignup` is true
 * (`ALLOW_PUBLIC_SIGNUP=true`). Route `beforeLoad` redirects to `/login` otherwise.
 */
export function SignupPage() {
  const { m } = useLocale()
  const navigate = useNavigate()
  const search = useSearch({ from: '/sign-up' })
  const qc = useQueryClient()
  const [error, setError] = useState<string | null>(null)
  const me = useMe()

  useEffect(() => {
    if (!me.data) return
    const target = postAuthTarget(me.data, search.next)
    void navigate({ href: target, replace: true })
  }, [me.data, navigate, search.next])

  const form = useForm({
    defaultValues: {
      name: '',
      email: '',
      password: '',
      confirm: '',
    },
    validators: {
      onSubmit: ({ value }) => {
        const parsed = signupSchema.safeParse(value)
        if (parsed.success) return
        const flat = parsed.error.flatten().fieldErrors
        return {
          form: m.errValidation,
          fields: {
            name: flat.name?.[0] ? m.signUpNameRequired : undefined,
            email: flat.email?.[0] ? m.errEmailInvalid : undefined,
            password: flat.password?.[0] ? m.resetPasswordTooShort : undefined,
            confirm: flat.confirm?.[0] ? m.resetPasswordMismatch : undefined,
          },
        }
      },
    },
    onSubmit: async ({ value }) => {
      setError(null)
      const parsed = signupSchema.safeParse(value)
      if (!parsed.success) return
      const { email, password, name } = parsed.data
      try {
        await apiFetch('/api/auth/sign-up/email', {
          method: 'POST',
          body: JSON.stringify({ email, password, name }),
        })
      } catch (e) {
        const msg = signupErrorMessage(e, m)
        setError(msg)
        toast.error(m.error, { description: msg })
        return
      }
      dropPrincipalCache(qc)
      try {
        let meAfter: MeResponse
        try {
          meAfter = await qc.fetchQuery({
            queryKey: meQueryKey,
            queryFn: fetchMe,
          })
        } catch (e) {
          if (!isUnauthorized(e)) throw e
          await apiFetch('/api/auth/sign-in/email', {
            method: 'POST',
            body: JSON.stringify({ email, password }),
          })
          dropPrincipalCache(qc)
          meAfter = await qc.fetchQuery({
            queryKey: meQueryKey,
            queryFn: fetchMe,
          })
        }
        toast.success(m.signUp, { description: email })
        const target = postAuthTarget(meAfter, search.next)
        await navigate({ href: target, replace: true })
      } catch (e) {
        const msg = profileErrorMessage(e, m)
        setError(msg)
        toast.error(m.error, { description: msg })
      }
    },
  })

  return (
    <AuthPage title={m.signUpTitle} description={m.signUpDesc} showName>
      <form
        className="flex flex-col gap-6"
        onSubmit={(e) => {
          e.preventDefault()
          e.stopPropagation()
          void form.handleSubmit()
        }}
      >
        <FieldGroup>
          <form.Field name="name">
            {(field) => {
              const err = field.state.meta.errors[0]
              const errId = `${field.name}-error`
              const invalid = Boolean(err)
              return (
                <Field>
                  <FieldLabel htmlFor={field.name}>{m.signUpName}</FieldLabel>
                  <Input
                    id={field.name}
                    type="text"
                    autoComplete="name"
                    value={field.state.value}
                    onBlur={field.handleBlur}
                    onChange={(e) => field.handleChange(e.target.value)}
                    aria-invalid={invalid || undefined}
                    aria-describedby={invalid ? errId : undefined}
                  />
                  {invalid ? <FieldError id={errId}>{String(err)}</FieldError> : null}
                </Field>
              )
            }}
          </form.Field>
          <form.Field name="email">
            {(field) => {
              const err = field.state.meta.errors[0]
              const errId = `${field.name}-error`
              const invalid = Boolean(err)
              return (
                <Field>
                  <FieldLabel htmlFor={field.name}>{m.email}</FieldLabel>
                  <Input
                    id={field.name}
                    type="email"
                    autoComplete="email"
                    placeholder="m@example.com"
                    value={field.state.value}
                    onBlur={field.handleBlur}
                    onChange={(e) => field.handleChange(e.target.value)}
                    aria-invalid={invalid || undefined}
                    aria-describedby={invalid ? errId : undefined}
                  />
                  {invalid ? <FieldError id={errId}>{String(err)}</FieldError> : null}
                </Field>
              )
            }}
          </form.Field>
          <form.Field name="password">
            {(field) => (
              <PasswordField
                name={field.name}
                label={<FieldLabel htmlFor={field.name}>{m.password}</FieldLabel>}
                showPasswordLabel={m.showPasswordLabel}
                hidePasswordLabel={m.hidePasswordLabel}
                autoComplete="new-password"
                value={field.state.value}
                onBlur={field.handleBlur}
                onChange={field.handleChange}
                error={field.state.meta.errors[0]}
              />
            )}
          </form.Field>
          <form.Field name="confirm">
            {(field) => (
              <PasswordField
                name={field.name}
                label={<FieldLabel htmlFor={field.name}>{m.resetPasswordConfirm}</FieldLabel>}
                showPasswordLabel={m.showPasswordLabel}
                hidePasswordLabel={m.hidePasswordLabel}
                autoComplete="new-password"
                value={field.state.value}
                onBlur={field.handleBlur}
                onChange={field.handleChange}
                error={field.state.meta.errors[0]}
              />
            )}
          </form.Field>
          {error ? <FieldError>{error}</FieldError> : null}
          <form.Subscribe selector={(s) => s.isSubmitting}>
            {(isSubmitting) => (
              <Button type="submit" className="w-full" disabled={isSubmitting}>
                {m.signUpSubmit}
              </Button>
            )}
          </form.Subscribe>
        </FieldGroup>
      </form>

      <p className="text-center text-sm">
        <Link
          to="/login"
          search={search.next ? { next: search.next } : {}}
          className="underline-offset-4 hover:underline"
        >
          {m.signUpHasAccount}
        </Link>
      </p>

      <p className="text-center text-xs text-balance text-muted-foreground">{m.loginLegal}</p>
    </AuthPage>
  )
}
