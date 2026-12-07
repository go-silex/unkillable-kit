import { Field, FieldError, FieldLabel, PasswordInput } from '@kit/ui'
import type { ReactNode } from 'react'

export function PasswordField({
  name,
  label,
  labelSuffix,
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
  labelSuffix?: ReactNode
  autoComplete: 'current-password' | 'new-password'
  value: string
  onBlur: () => void
  onChange: (value: string) => void
  error: unknown
  markFieldInvalid?: boolean
  showPasswordLabel: string
  hidePasswordLabel: string
}) {
  const invalid = Boolean(error)
  const errId = `${name}-error`
  const fieldLabel = <FieldLabel htmlFor={name}>{label}</FieldLabel>
  return (
    <Field data-invalid={markFieldInvalid && invalid ? true : undefined}>
      {labelSuffix ? (
        <div className="flex items-center gap-2">
          {fieldLabel}
          {labelSuffix}
        </div>
      ) : (
        fieldLabel
      )}
      <PasswordInput
        id={name}
        name={name}
        showPasswordLabel={showPasswordLabel}
        hidePasswordLabel={hidePasswordLabel}
        autoComplete={autoComplete}
        value={value}
        onBlur={onBlur}
        onChange={(event) => onChange(event.target.value)}
        aria-invalid={invalid || undefined}
        aria-describedby={invalid ? errId : undefined}
      />
      {invalid ? <FieldError id={errId}>{String(error)}</FieldError> : null}
    </Field>
  )
}
