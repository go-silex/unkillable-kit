import {
  Field,
  FieldError,
  FieldLabel,
  FormOverlay,
  Input,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Textarea,
} from '@kit/ui'
import { useForm, useStore } from '@tanstack/react-form'
import { type RefObject, useId, useState } from 'react'
import { apiErrorFieldErrors, apiErrorToMessage, fieldErrorsFirstMessages } from '../lib/api'
import { createTaskSchema } from '../lib/schemas'
import type { Messages } from '../messages/fr'

type Props = {
  open: boolean
  onOpenChange: (open: boolean) => void
  returnFocusRef: RefObject<HTMLElement | null>
  m: Messages
  pending: boolean
  onSubmit: (input: {
    title: string
    description?: string
    visibility: 'internal' | 'shared'
    boardKey: string
  }) => Promise<void>
}

export function TaskCreateDialog({
  open,
  onOpenChange,
  returnFocusRef,
  m,
  pending,
  onSubmit,
}: Props) {
  const titleId = useId()
  const descriptionId = useId()
  const visibilityId = useId()
  const [submitError, setSubmitError] = useState<string>()
  const form = useForm({
    defaultValues: {
      title: '',
      description: '',
      visibility: 'shared' as 'internal' | 'shared',
    },
    validators: {
      onSubmit: ({ value }) => {
        const parsed = createTaskSchema.safeParse(value)
        if (parsed.success) return
        const flat = parsed.error.flatten().fieldErrors
        return {
          form: m.errValidation,
          fields: {
            title: flat.title?.[0] ? m.errTitleRequired : undefined,
            description: flat.description?.[0] ? m.errValidation : undefined,
            visibility: flat.visibility?.[0] ? m.errValidation : undefined,
          },
        }
      },
    },
    onSubmit: async ({ value }) => {
      const title = value.title.trim()
      const description = value.description.trim()
      try {
        await onSubmit({
          title,
          description: description || undefined,
          visibility: value.visibility,
          boardKey: 'main',
        })
        form.reset()
      } catch (error) {
        const message = apiErrorToMessage(error, m)
        const fieldErrors = apiErrorFieldErrors(error)
        if (fieldErrors) {
          const { title, description, visibility } = fieldErrorsFirstMessages(fieldErrors)
          if (title || description || visibility) {
            form.setErrorMap({
              onSubmit: { form: message, fields: { title, description, visibility } },
            })
            return
          }
        }
        setSubmitError(message)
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
      title={m.taskCreate}
      description={m.tasksDesc}
      dirty={dirty}
      pending={pending}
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
    >
      <form.Field name="title">
        {(field) => {
          const err = field.state.meta.errors[0]
          return (
            <Field>
              <FieldLabel htmlFor={titleId}>{m.taskTitle}</FieldLabel>
              <Input
                id={titleId}
                value={field.state.value}
                onChange={(e) => field.handleChange(e.target.value)}
                onBlur={field.handleBlur}
                aria-invalid={Boolean(err) || undefined}
                aria-describedby={err ? `${titleId}-error` : undefined}
              />
              {err ? <FieldError id={`${titleId}-error`}>{String(err)}</FieldError> : null}
            </Field>
          )
        }}
      </form.Field>
      <form.Field name="description">
        {(field) => {
          const err = field.state.meta.errors[0]
          return (
            <Field>
              <FieldLabel htmlFor={descriptionId}>{m.taskDescription}</FieldLabel>
              <Textarea
                id={descriptionId}
                value={field.state.value}
                onChange={(e) => field.handleChange(e.target.value)}
                rows={3}
                aria-invalid={Boolean(err) || undefined}
                aria-describedby={err ? `${descriptionId}-error` : undefined}
              />
              {err ? <FieldError id={`${descriptionId}-error`}>{String(err)}</FieldError> : null}
            </Field>
          )
        }}
      </form.Field>
      <form.Field name="visibility">
        {(field) => {
          const err = field.state.meta.errors[0]
          return (
            <Field>
              <FieldLabel htmlFor={visibilityId}>{m.taskVisibility}</FieldLabel>
              <Select
                value={field.state.value}
                onValueChange={(v) => field.handleChange((v as 'internal' | 'shared') ?? 'shared')}
                items={[
                  { label: m.taskVisibilityShared, value: 'shared' },
                  { label: m.taskVisibilityInternal, value: 'internal' },
                ]}
              >
                <SelectTrigger
                  id={visibilityId}
                  aria-invalid={Boolean(err) || undefined}
                  aria-describedby={err ? `${visibilityId}-error` : undefined}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    <SelectItem value="shared">{m.taskVisibilityShared}</SelectItem>
                    <SelectItem value="internal">{m.taskVisibilityInternal}</SelectItem>
                  </SelectGroup>
                </SelectContent>
              </Select>
              {err ? <FieldError id={`${visibilityId}-error`}>{String(err)}</FieldError> : null}
            </Field>
          )
        }}
      </form.Field>
    </FormOverlay>
  )
}
