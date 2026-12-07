/** @vitest-environment happy-dom */

import { FieldLabel } from '@kit/ui'
import { useForm } from '@tanstack/react-form'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { ChangePasswordForm } from './change-password-form'
import { ForgotPasswordForm } from './forgot-password-form'
import { PasswordField } from './password-field'
import { ResetPasswordForm } from './reset-password-form'

const forgotCopy = {
  email: 'Email',
  errEmailInvalid: 'bad email',
  errValidation: 'invalid',
  forgotSubmit: 'Send',
  forgotEmailHint: 'hint',
  forgotSentTitle: 'sent-title',
  forgotSentDesc: 'sent-desc',
  error: 'Error',
}

const resetCopy = {
  errValidation: 'invalid',
  showPasswordLabel: 'Show password',
  hidePasswordLabel: 'Hide password',
  resetPasswordNew: 'New',
  resetPasswordConfirm: 'Confirm',
  resetPasswordSubmit: 'Reset',
  resetPasswordTooShort: 'short',
  resetPasswordMismatch: 'mismatch',
  resetPasswordMissingToken: 'no token',
  resetPasswordSuccess: 'ok',
  error: 'Error',
}

const changeCopy = {
  errValidation: 'invalid',
  showPasswordLabel: 'Show password',
  hidePasswordLabel: 'Hide password',
  changePasswordCurrent: 'Current',
  changePasswordNew: 'New',
  changePasswordConfirm: 'Confirm',
  changePasswordSubmit: 'Update',
  changePasswordSuccess: 'updated',
  changePasswordWrong: 'wrong',
  changePasswordReauth: 'reauth',
  changePasswordRevokeOthers: 'Replace the session in this browser',
  changePasswordTooShort: 'short',
  changePasswordMismatch: 'mismatch',
  changePasswordCurrentRequired: 'required',
  errRateLimited: 'slow',
  loading: '…',
  error: 'Error',
}

async function checkPasswordAttribute(label: string, value: string) {
  const user = userEvent.setup()
  const input = screen.getByLabelText(label)
  const field = within(input.closest('[data-slot="field"]') as HTMLElement)
  expect(input.getAttribute('value')).toBeNull()
  await user.type(input, value)
  expect(input.getAttribute('value')).toBeNull()
  await user.click(field.getByRole('button', { name: 'Show password' }))
  expect(input).toHaveAttribute('type', 'text')
  expect(input.getAttribute('value')).toBeNull()
  await user.click(field.getByRole('button', { name: 'Hide password' }))
  expect(input).toHaveAttribute('type', 'password')
  expect(input.getAttribute('value')).toBeNull()
}

function ValidationFixture() {
  const form = useForm({ defaultValues: { password: 'initial' } })
  return (
    <form.Field
      name="password"
      validators={{
        onBlur: ({ value }) => (value === 'initialxy' ? 'blur error' : undefined),
        onChange: ({ value }) => (value === 'initialx' ? 'change error' : undefined),
      }}
    >
      {(field) => (
        <PasswordField
          name={field.name}
          label={<FieldLabel htmlFor={field.name}>Password</FieldLabel>}
          autoComplete="new-password"
          value={field.state.value}
          onBlur={field.handleBlur}
          onChange={field.handleChange}
          error={field.state.meta.errors[0]}
          showPasswordLabel="Show password"
          hidePasswordLabel="Hide password"
        />
      )}
    </form.Field>
  )
}

it('retains the initial value and triggers blur and change validation without an attribute', async () => {
  const user = userEvent.setup()
  render(<ValidationFixture />)
  const input = screen.getByLabelText('Password')
  expect(input).toHaveValue('initial')
  expect(input.getAttribute('value')).toBeNull()
  await user.type(input, 'x')
  expect(await screen.findByText('change error')).toBeInTheDocument()
  await user.type(input, 'y')
  await user.tab()
  expect(await screen.findByText('blur error')).toBeInTheDocument()
  expect(input.getAttribute('value')).toBeNull()
})

function ControlledPasswordFixture({
  onSubmit,
  clearOnReset = false,
  cancelReset = false,
  onChangeObserved,
}: {
  onSubmit: (value: string) => void
  clearOnReset?: boolean
  cancelReset?: boolean
  onChangeObserved?: (value: string) => void
}) {
  const [value, setValue] = useState('initial')
  return (
    <form
      onReset={(event) => {
        if (cancelReset) event.preventDefault()
        if (clearOnReset) setValue('')
      }}
      onSubmit={(event) => {
        event.preventDefault()
        onSubmit(value)
      }}
    >
      <PasswordField
        name="password"
        label={<FieldLabel htmlFor="password">Password</FieldLabel>}
        autoComplete="new-password"
        value={value}
        onBlur={() => {}}
        onChange={(next) => {
          onChangeObserved?.(next)
          setValue(next.replaceAll('!', ''))
        }}
        error={undefined}
        showPasswordLabel="Show password"
        hidePasswordLabel="Hide password"
      />
      <button type="reset">Reset</button>
      <button type="submit">Submit</button>
    </form>
  )
}

it('displays the owner value after a rejected edit and submits that value', async () => {
  const user = userEvent.setup()
  const onSubmit = vi.fn()
  render(<ControlledPasswordFixture onSubmit={onSubmit} />)
  const input = screen.getByLabelText('Password') as HTMLInputElement
  await user.type(input, '!')
  expect(input).toHaveValue('initial')
  expect(input.getAttribute('value')).toBeNull()
  await user.click(screen.getByRole('button', { name: 'Submit' }))
  expect(onSubmit).toHaveBeenCalledWith(input.value)
  expect(onSubmit).toHaveBeenCalledWith('initial')
})

it('restores the owner value after native reset before the next submission', async () => {
  const user = userEvent.setup()
  const onSubmit = vi.fn()
  render(<ControlledPasswordFixture onSubmit={onSubmit} />)
  const input = screen.getByLabelText('Password') as HTMLInputElement
  await user.type(input, 'x')
  act(() => input.form!.reset())
  await waitFor(() => expect(input).toHaveValue('initialx'))
  await user.click(screen.getByRole('button', { name: 'Submit' }))
  expect(onSubmit).toHaveBeenCalledWith(input.value)
  expect(onSubmit).toHaveBeenCalledWith('initialx')
  expect(input.getAttribute('value')).toBeNull()
})

it('restores the owner value when reset default action follows microtasks', async () => {
  const user = userEvent.setup()
  const onSubmit = vi.fn()
  render(<ControlledPasswordFixture onSubmit={onSubmit} />)
  const input = screen.getByLabelText('Password') as HTMLInputElement
  await user.type(input, 'x')
  act(() => fireEvent.reset(input.form!))
  await Promise.resolve()
  input.value = ''
  await waitFor(() => expect(input).toHaveValue('initialx'))
  await user.click(screen.getByRole('button', { name: 'Submit' }))
  expect(onSubmit).toHaveBeenCalledWith(input.value)
  expect(onSubmit).toHaveBeenCalledWith('initialx')
  expect(input.getAttribute('value')).toBeNull()
})

it('clears the displayed and submitted value when the owner resets its state', async () => {
  const user = userEvent.setup()
  const onSubmit = vi.fn()
  render(<ControlledPasswordFixture onSubmit={onSubmit} clearOnReset />)
  const input = screen.getByLabelText('Password') as HTMLInputElement
  await user.type(input, 'x')
  act(() => fireEvent.reset(input.form!))
  await waitFor(() => expect(input).toHaveValue(''))
  await user.click(screen.getByRole('button', { name: 'Submit' }))
  expect(onSubmit).toHaveBeenCalledWith('')
  expect(input.getAttribute('value')).toBeNull()
})

it('preserves the displayed and submitted value when the form cancels reset', async () => {
  const user = userEvent.setup()
  const onSubmit = vi.fn()
  const onChangeObserved = vi.fn()
  render(
    <ControlledPasswordFixture
      onSubmit={onSubmit}
      cancelReset
      onChangeObserved={onChangeObserved}
    />,
  )
  const input = screen.getByLabelText('Password') as HTMLInputElement
  await user.type(input, 'x')
  onChangeObserved.mockClear()
  act(() => {
    fireEvent.reset(input.form!)
    fireEvent.submit(input.form!)
  })
  expect(input).toHaveValue('initialx')
  expect(new FormData(input.form!).get('password')).toBe('initialx')
  expect(onChangeObserved).not.toHaveBeenCalled()
  expect(onSubmit).toHaveBeenCalledWith('initialx')
  expect(input.getAttribute('value')).toBeNull()
})

describe('ForgotPasswordForm', () => {
  it('POSTs email + redirectTo then shows sent copy', async () => {
    const user = userEvent.setup()
    const authFetch = vi.fn().mockResolvedValue({})
    const notify = { success: vi.fn(), error: vi.fn(), message: vi.fn() }
    render(
      <ForgotPasswordForm
        fetch={authFetch}
        copy={forgotCopy}
        resetRedirectTo="https://app.example/reset-password"
        notify={notify}
      />,
    )
    await user.type(screen.getByLabelText('Email'), 'ada@kit.local')
    await user.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => {
      expect(authFetch).toHaveBeenCalledWith(
        '/api/auth/request-password-reset',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            email: 'ada@kit.local',
            redirectTo: 'https://app.example/reset-password',
          }),
        }),
      )
    })
    expect(await screen.findByText('sent-desc')).toBeInTheDocument()
    expect(notify.message).toHaveBeenCalledWith('sent-title', 'sent-desc')
  })

  it('still claims sent on 400 (anti-enumeration)', async () => {
    const user = userEvent.setup()
    const authFetch = vi.fn().mockRejectedValue({ status: 400 })
    const notify = { success: vi.fn(), error: vi.fn(), message: vi.fn() }
    render(
      <ForgotPasswordForm
        fetch={authFetch}
        copy={forgotCopy}
        resetRedirectTo="https://app.example/reset-password"
        notify={notify}
      />,
    )
    await user.type(screen.getByLabelText('Email'), 'ada@kit.local')
    await user.click(screen.getByRole('button', { name: 'Send' }))
    expect(await screen.findByText('sent-desc')).toBeInTheDocument()
    expect(notify.error).not.toHaveBeenCalled()
  })

  it('does not claim sent on 429', async () => {
    const user = userEvent.setup()
    const authFetch = vi.fn().mockRejectedValue({ status: 429, code: 'RATE_LIMITED' })
    const notify = { success: vi.fn(), error: vi.fn(), message: vi.fn() }
    render(
      <ForgotPasswordForm
        fetch={authFetch}
        copy={forgotCopy}
        resetRedirectTo="https://app.example/reset-password"
        notify={notify}
        rateLimitedDescription={() => 'slow'}
      />,
    )
    await user.type(screen.getByLabelText('Email'), 'ada@kit.local')
    await user.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => {
      expect(notify.error).toHaveBeenCalledWith('Error', 'slow')
    })
    expect(screen.getByRole('button', { name: 'Send' })).toBeInTheDocument()
  })

  it('does not claim sent on HTTP 500', async () => {
    const user = userEvent.setup()
    const authFetch = vi.fn().mockRejectedValue(new Error('HTTP 500'))
    const notify = { success: vi.fn(), error: vi.fn(), message: vi.fn() }
    render(
      <ForgotPasswordForm
        fetch={authFetch}
        copy={forgotCopy}
        resetRedirectTo="https://app.example/reset-password"
        notify={notify}
        rateLimitedDescription={() => 'down'}
      />,
    )
    await user.type(screen.getByLabelText('Email'), 'ada@kit.local')
    await user.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => {
      expect(notify.error).toHaveBeenCalled()
    })
    expect(screen.getByRole('button', { name: 'Send' })).toBeInTheDocument()
  })
})

describe('ResetPasswordForm', () => {
  it('associates invalid new-password fields without marking the field container', async () => {
    const user = userEvent.setup()
    render(<ResetPasswordForm fetch={vi.fn()} copy={resetCopy} token="token" />)
    const input = screen.getByLabelText('New')
    expect(input).toHaveAttribute('autocomplete', 'new-password')
    expect(screen.getByLabelText('Confirm')).toHaveAttribute('autocomplete', 'new-password')
    await user.click(screen.getByRole('button', { name: 'Reset' }))
    await waitFor(() => expect(input).toHaveAttribute('aria-invalid', 'true'))
    expect(input).toHaveAttribute('aria-describedby', 'password-error')
    expect(document.getElementById('password-error')).toHaveTextContent('short')
    expect(input.closest('[data-slot="field"]')).not.toHaveAttribute('data-invalid')
  })

  it('POSTs newPassword + token then onSuccess', async () => {
    const user = userEvent.setup()
    const authFetch = vi.fn().mockResolvedValue({})
    const onSuccess = vi.fn()
    render(
      <ResetPasswordForm fetch={authFetch} copy={resetCopy} token="tok_1" onSuccess={onSuccess} />,
    )
    await checkPasswordAttribute('New', '12345678')
    await checkPasswordAttribute('Confirm', '12345678')
    for (const toggle of screen.getAllByRole('button', { name: 'Show password' }))
      await user.click(toggle)
    await user.click(screen.getByRole('button', { name: 'Reset' }))
    await waitFor(() => {
      expect(authFetch).toHaveBeenCalledWith(
        '/api/auth/reset-password',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ newPassword: '12345678', token: 'tok_1' }),
        }),
      )
    })
    expect(onSuccess).toHaveBeenCalled()
    for (const label of ['New', 'Confirm']) {
      const input = screen.getByLabelText(label)
      expect(input).toHaveValue('')
      await user.type(input, 'nextpass')
      expect(input).toHaveAttribute('type', 'password')
    }
  })

  it('keeps submission locked while the success callback is pending', async () => {
    const user = userEvent.setup()
    const authFetch = vi.fn().mockResolvedValue({})
    let resolve!: () => void
    const promise = new Promise<void>((done) => {
      resolve = done
    })
    const onSuccess = vi.fn(() => promise)
    render(
      <ResetPasswordForm fetch={authFetch} copy={resetCopy} token="tok_1" onSuccess={onSuccess} />,
    )
    const password = screen.getByLabelText('New')
    const confirm = screen.getByLabelText('Confirm')
    const submit = screen.getByRole('button', { name: 'Reset' })
    await user.type(password, '12345678')
    await user.type(confirm, '12345678')
    await user.click(submit)
    await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce())

    try {
      expect(submit).toBeDisabled()
      await user.type(password, 'nextpass')
      await user.type(confirm, 'nextpass')
      await user.click(submit)
      expect(authFetch).toHaveBeenCalledOnce()
    } finally {
      resolve()
      await waitFor(() => expect(submit).toBeEnabled())
    }
  })
})

describe('ChangePasswordForm', () => {
  it('marks invalid current-password fields and keeps autocomplete associations', async () => {
    const user = userEvent.setup()
    render(<ChangePasswordForm fetch={vi.fn()} copy={changeCopy} />)
    const input = screen.getByLabelText('Current')
    expect(input).toHaveAttribute('autocomplete', 'current-password')
    expect(screen.getByLabelText('New')).toHaveAttribute('autocomplete', 'new-password')
    expect(screen.getByLabelText('Confirm')).toHaveAttribute('autocomplete', 'new-password')
    await user.click(screen.getByRole('button', { name: 'Update' }))
    await waitFor(() => expect(input).toHaveAttribute('aria-invalid', 'true'))
    expect(input).toHaveAttribute('aria-describedby', 'currentPassword-error')
    expect(document.getElementById('currentPassword-error')).toHaveTextContent('required')
    expect(input.closest('[data-slot="field"]')).toHaveAttribute('data-invalid', 'true')
  })

  it('POSTs current/new/revoke then resets fields', async () => {
    const user = userEvent.setup()
    const authFetch = vi.fn().mockResolvedValue({})
    const notify = { success: vi.fn(), error: vi.fn(), message: vi.fn() }
    render(<ChangePasswordForm fetch={authFetch} copy={changeCopy} notify={notify} />)
    await checkPasswordAttribute('Current', 'oldpass1')
    await checkPasswordAttribute('New', '12345678')
    await checkPasswordAttribute('Confirm', '12345678')
    for (const toggle of screen.getAllByRole('button', { name: 'Show password' }))
      await user.click(toggle)
    await user.click(screen.getByRole('button', { name: 'Update' }))
    await waitFor(() => {
      expect(authFetch).toHaveBeenCalledWith(
        '/api/auth/change-password',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            currentPassword: 'oldpass1',
            newPassword: '12345678',
            revokeOtherSessions: true,
          }),
        }),
      )
    })
    expect(notify.success).toHaveBeenCalledWith('updated')
    for (const label of ['Current', 'New', 'Confirm']) {
      const input = screen.getByLabelText(label)
      expect(input).toHaveValue('')
      await user.type(input, 'nextpass')
      expect(input).toHaveAttribute('type', 'password')
    }
  })

  it('masks the next password after a failed change clears the new and confirmation fields', async () => {
    const user = userEvent.setup()
    const authFetch = vi.fn().mockRejectedValue(new Error('Request failed'))
    const notify = { success: vi.fn(), error: vi.fn(), message: vi.fn() }
    render(<ChangePasswordForm fetch={authFetch} copy={changeCopy} notify={notify} />)
    const current = screen.getByLabelText('Current')
    const next = screen.getByLabelText('New')
    const confirm = screen.getByLabelText('Confirm')
    await user.type(current, 'oldpass1')
    await user.type(next, '12345678')
    await user.type(confirm, '12345678')
    for (const toggle of screen.getAllByRole('button', { name: 'Show password' })) {
      await user.click(toggle)
    }
    expect(next).toHaveAttribute('type', 'text')
    expect(confirm).toHaveAttribute('type', 'text')
    await user.click(screen.getByRole('button', { name: 'Update' }))
    await waitFor(() => {
      expect(next).toHaveValue('')
      expect(confirm).toHaveValue('')
    })
    expect(current).toHaveValue('oldpass1')
    for (const input of [next, confirm]) {
      await user.type(input, 'nextpass')
      expect(input).toHaveAttribute('type', 'password')
    }
  })
})
