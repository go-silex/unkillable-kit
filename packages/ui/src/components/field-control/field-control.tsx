import { type ComponentProps, type ReactNode, useId } from 'react'
import { Field, FieldDescription, FieldError, FieldLabel } from '../ui/field'

/** Attributes to spread on the one element that takes focus. */
export type FieldControlAttributes = {
  id: string
  'aria-describedby': string | undefined
  'aria-invalid': true | undefined
}

export type FieldControlProps = Omit<
  ComponentProps<typeof Field>,
  'id' | 'children' | 'data-invalid'
> & {
  /** Id of the control, not of the surrounding field. Generated when omitted. */
  id?: string
  label: ReactNode
  hint?: ReactNode
  /** Replaces the hint and marks the control invalid while present. */
  error?: ReactNode
  children: (control: FieldControlAttributes) => ReactNode
}

export function FieldControl({ id, label, hint, error, children, ...props }: FieldControlProps) {
  const generatedId = useId()
  const controlId = id ?? generatedId
  const descriptionId = `${generatedId}-description`
  const invalid = error ? true : undefined

  return (
    <Field {...props} data-invalid={invalid}>
      <FieldLabel htmlFor={controlId}>{label}</FieldLabel>
      {children({
        id: controlId,
        'aria-describedby': error || hint ? descriptionId : undefined,
        'aria-invalid': invalid,
      })}
      {error ? (
        <FieldError id={descriptionId}>{error}</FieldError>
      ) : hint ? (
        <FieldDescription id={descriptionId}>{hint}</FieldDescription>
      ) : null}
    </Field>
  )
}
