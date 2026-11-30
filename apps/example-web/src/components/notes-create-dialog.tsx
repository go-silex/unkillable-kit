import { Field, FieldError, FieldLabel, FormOverlay, Input, Textarea } from '@kit/ui'
import { useForm, useStore } from '@tanstack/react-form'
import { type RefObject, useState } from 'react'
import { toast } from 'sonner'
import { apiErrorFieldErrors, apiErrorToMessage, fieldErrorsFirstMessages } from '../lib/api'
import { useLocale } from '../lib/locale'
import { useCreateNote } from '../lib/notes'
import { createNoteSchema } from '../lib/schemas'

export function NotesCreateDialog({
  open,
  onOpenChange,
  returnFocusRef,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  returnFocusRef: RefObject<HTMLElement | null>
}) {
  const { m } = useLocale()
  const createNote = useCreateNote()
  const [submitError, setSubmitError] = useState<string>()

  const form = useForm({
    defaultValues: { title: '', body: '' },
    validators: {
      onSubmit: ({ value }) => {
        const parsed = createNoteSchema.safeParse(value)
        if (parsed.success) return
        const flat = parsed.error.flatten().fieldErrors
        return {
          form: m.errValidation,
          fields: {
            title: flat.title?.[0] ? m.errValidation : undefined,
            body: flat.body?.[0] ? m.errValidation : undefined,
          },
        }
      },
    },
    onSubmit: async ({ value }) => {
      // Reset/close only after success — keep draft if the API rejects.
      try {
        await createNote.mutateAsync(value)
        toast.success(m.noteCreated)
        form.reset()
        onOpenChange(false)
      } catch (e) {
        const message = apiErrorToMessage(e, m)
        // Wire fieldErrors (kit ValidationDetails) → form field state; toast if no mapped fields.
        const fe = apiErrorFieldErrors(e)
        if (fe) {
          const fields = fieldErrorsFirstMessages(fe)
          const titleMsg = fields.title
          const bodyMsg = fields.body
          if (titleMsg || bodyMsg) {
            form.setErrorMap({
              onSubmit: {
                form: message,
                fields: {
                  title: titleMsg,
                  body: bodyMsg,
                },
              },
            })
            return
          }
        }
        setSubmitError(message)
        toast.error(m.error, { description: message })
      }
    },
  })

  const dirty = useStore(form.store, (state) => !state.isDefaultValue)

  return (
    <FormOverlay
      open={open}
      returnFocusRef={returnFocusRef}
      onOpenChange={(next) => {
        if (!next) {
          form.reset()
          setSubmitError(undefined)
        }
        onOpenChange(next)
      }}
      title={m.createNote}
      description={m.notesDesc}
      dirty={dirty}
      pending={createNote.isPending}
      error={submitError}
      onSubmit={() => {
        setSubmitError(undefined)
        return form.handleSubmit()
      }}
      labels={{
        submit: m.save,
        pending: m.saving,
        cancel: m.cancel,
        close: m.formOverlayClose,
        discardTitle: m.formOverlayDiscardTitle,
        discardDescription: m.formOverlayDiscardDescription,
        discardConfirm: m.formOverlayDiscardConfirm,
        discardKeep: m.formOverlayDiscardKeep,
      }}
      className="sm:max-w-md"
    >
      <form.Field name="title">
        {(field) => {
          const err = field.state.meta.errors[0]
          const errId = `${field.name}-error`
          const invalid = Boolean(err)
          return (
            <Field>
              <FieldLabel htmlFor={field.name}>{m.title}</FieldLabel>
              <Input
                id={field.name}
                value={field.state.value}
                onChange={(e) => field.handleChange(e.target.value)}
                onBlur={field.handleBlur}
                aria-invalid={invalid || undefined}
                aria-describedby={invalid ? errId : undefined}
              />
              {invalid ? <FieldError id={errId}>{String(err)}</FieldError> : null}
            </Field>
          )
        }}
      </form.Field>
      <form.Field name="body">
        {(field) => {
          const err = field.state.meta.errors[0]
          const errId = `${field.name}-error`
          const invalid = Boolean(err)
          return (
            <Field>
              <FieldLabel htmlFor={field.name}>{m.body}</FieldLabel>
              <Textarea
                id={field.name}
                value={field.state.value}
                onChange={(e) => field.handleChange(e.target.value)}
                onBlur={field.handleBlur}
                rows={4}
                placeholder={m.noteBodyHint}
                aria-invalid={invalid || undefined}
                aria-describedby={invalid ? errId : undefined}
              />
              {invalid ? <FieldError id={errId}>{String(err)}</FieldError> : null}
            </Field>
          )
        }}
      </form.Field>
    </FormOverlay>
  )
}
