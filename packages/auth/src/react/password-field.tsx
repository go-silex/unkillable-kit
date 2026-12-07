import { Field, FieldError, PasswordInput } from '@kit/ui'
import { type ReactNode, useLayoutEffect, useReducer, useRef } from 'react'
import { flushSync } from 'react-dom'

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
  const valueRef = useRef(value)
  const onChangeRef = useRef(onChange)
  const [, reconcile] = useReducer((version: number) => version + 1, 0)
  useLayoutEffect(() => {
    valueRef.current = value
    onChangeRef.current = onChange
    const input = inputRef.current
    if (input && input.value !== value) input.value = value
  })
  useLayoutEffect(() => {
    const form = inputRef.current?.form
    if (!form) return
    const sync = () => {
      const input = inputRef.current
      if (input && input.value !== valueRef.current) input.value = valueRef.current
    }
    const onReset = () => {
      // Commit the owner update before a same-turn submit reads its state.
      flushSync(() => {
        onChangeRef.current('')
        reconcile()
      })
      // The native reset runs after this handler; a rejecting owner still wins.
      if (valueRef.current !== '') queueMicrotask(sync)
    }
    form.addEventListener('reset', onReset)
    return () => {
      form.removeEventListener('reset', onReset)
    }
  }, [])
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
        onChange={(event) => {
          onChange(event.target.value)
          reconcile()
        }}
        aria-invalid={invalid || undefined}
        aria-describedby={invalid ? errId : undefined}
      />
      {invalid ? <FieldError id={errId}>{String(error)}</FieldError> : null}
    </Field>
  )
}
