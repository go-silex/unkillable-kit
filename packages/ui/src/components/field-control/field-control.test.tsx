import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import { Input } from '../ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select'
import { Textarea } from '../ui/textarea'
import { FieldControl } from './field-control'

function EmailField({ error, hint }: { error?: string; hint?: string }) {
  return (
    <FieldControl label="Email" hint={hint} error={error}>
      {(control) => <Input {...control} name="email" />}
    </FieldControl>
  )
}

it('replaces the hint with the error, then restores it without losing the draft or focus', async () => {
  const user = userEvent.setup()
  const { rerender } = render(<EmailField hint="Use a work address." />)
  const email = screen.getByRole('textbox', { name: 'Email' })
  expect(email).toHaveAccessibleDescription('Use a work address.')
  expect(email).not.toHaveAttribute('aria-invalid')

  await user.click(screen.getByText('Email'))
  expect(email).toHaveFocus()
  await user.keyboard('claire')

  rerender(<EmailField hint="Use a work address." error="Missing domain." />)
  expect(screen.getByRole('alert')).toHaveTextContent('Missing domain.')
  expect(email).toHaveAccessibleDescription('Missing domain.')
  expect(email).toHaveAttribute('aria-invalid', 'true')
  expect(screen.queryByText('Use a work address.')).not.toBeInTheDocument()

  rerender(<EmailField hint="Use a work address." error="" />)
  expect(email).toHaveAccessibleDescription('Use a work address.')
  expect(email).not.toHaveAttribute('aria-invalid')
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  expect(email).toHaveFocus()
  expect(email).toHaveValue('claire')
})

it('drops the description reference when there is no hint or error', () => {
  const { rerender } = render(<EmailField error="Missing domain." />)
  const email = screen.getByRole('textbox', { name: 'Email' })
  expect(email).toHaveAccessibleDescription('Missing domain.')
  rerender(<EmailField />)
  expect(email).not.toHaveAttribute('aria-describedby')
})

it('keeps a supplied control id and separates fields that share a label', async () => {
  const user = userEvent.setup()
  render(
    <>
      <FieldControl id="billing-city" label="City" hint="For invoices.">
        {(control) => <Input {...control} />}
      </FieldControl>
      <FieldControl label="City" hint="For parcels.">
        {(control) => <Input {...control} />}
      </FieldControl>
      <FieldControl label="City" error="Required.">
        {(control) => <Input {...control} />}
      </FieldControl>
    </>,
  )
  const [billing, parcels, required] = screen.getAllByRole('textbox', { name: 'City' })
  expect(billing).toHaveAttribute('id', 'billing-city')
  expect(billing).toHaveAccessibleDescription('For invoices.')
  expect(parcels).toHaveAccessibleDescription('For parcels.')
  expect(required).toHaveAccessibleDescription('Required.')
  expect(billing).not.toHaveAttribute('aria-invalid')
  await user.click(screen.getAllByText('City')[1] as HTMLElement)
  expect(parcels).toHaveFocus()
})

it('leaves values, native events and FormData to the controls', async () => {
  const user = userEvent.setup()
  const onChange = vi.fn()
  render(
    <form aria-label="Contact">
      <FieldControl label="Email">{(control) => <Input {...control} name="email" />}</FieldControl>
      <FieldControl label="Message" error="Too short.">
        {(control) => <Textarea {...control} name="message" />}
      </FieldControl>
      <FieldControl label="Language">
        {(control) => (
          <select
            {...control}
            name="language"
            onChange={(event) => onChange(event.currentTarget.value)}
          >
            <option value="en">English</option>
            <option value="fr">French</option>
          </select>
        )}
      </FieldControl>
    </form>,
  )
  await user.type(screen.getByRole('textbox', { name: 'Email' }), 'claire@example.com')
  await user.type(screen.getByRole('textbox', { name: 'Message' }), 'Hello')
  await user.selectOptions(screen.getByRole('combobox', { name: 'Language' }), 'fr')

  expect(onChange.mock.calls).toEqual([['fr']])
  const form = screen.getByRole<HTMLFormElement>('form', { name: 'Contact' })
  expect(Object.fromEntries(new FormData(form))).toEqual({
    email: 'claire@example.com',
    message: 'Hello',
    language: 'fr',
  })
})

it('names and describes the Kit Select through its trigger', () => {
  render(
    <FieldControl label="Visibility" error="Choose one.">
      {(control) => (
        <Select items={[{ label: 'Shared', value: 'shared' }]} defaultValue="shared">
          <SelectTrigger {...control}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="shared">Shared</SelectItem>
          </SelectContent>
        </Select>
      )}
    </FieldControl>,
  )
  const trigger = screen.getByRole('combobox', { name: 'Visibility' })
  expect(trigger).toHaveAccessibleDescription('Choose one.')
  expect(trigger).toHaveAttribute('aria-invalid', 'true')
  expect(trigger).toHaveTextContent('Shared')
})
