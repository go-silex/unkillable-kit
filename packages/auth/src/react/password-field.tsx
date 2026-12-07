import { Field, FieldError, PasswordInput } from '@kit/ui'
import { type ReactNode, useLayoutEffect, useRef } from 'react'

export function PasswordField({
  name,
  label,
  autoComplete,
  value,
  onBlur,
  onChange,
  error,
  markFieldInvalid = false,
  showPasswordLabel,
  hidePasswordLabel,
}: {
  name: string
  label: ReactNode
  autoComplete: 'current-password' | 'new-password'
  value: string
  onBlur: () => void
  onChange: (value: string) => void
  error: unknown
  markFieldInvalid?: boolean
  showPasswordLabel: string
  hidePasswordLabel: string
}) {
  const inputRef = useRef<HTMLInputElement>(null)
  useLayoutEffect(() => {
    if (inputRef.current && inputRef.current.value !== value) inputRef.current.value = value
  }, [value])
  const invalid = Boolean(error)
  const errId = `${name}-error`
  return (
    <Field data-invalid={markFieldInvalid && invalid ? true : undefined}>
      {label}
      <PasswordInput
        id={name}
        name={name}
        showPasswordLabel={showPasswordLabel}
        hidePasswordLabel={hidePasswordLabel}
        autoComplete={autoComplete}
        ref={inputRef}
        maskWhenEmpty={value === ''}
        onBlur={onBlur}
        onChange={(event) => onChange(event.target.value)}
        aria-invalid={invalid || undefined}
        aria-describedby={invalid ? errId : undefined}
      />
      {invalid ? <FieldError id={errId}>{String(error)}</FieldError> : null}
    </Field>
  )
}
