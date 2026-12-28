import { render, screen } from '@testing-library/react'
import { fr } from 'react-day-picker/locale'
import { expect, it } from 'vitest'
import { Calendar } from './calendar'
import { Spinner } from './spinner'

it('provides a default accessible label for the spinner', () => {
  render(<Spinner />)
  expect(screen.getByRole('status', { name: 'Loading' })).toBeInTheDocument()
})

it('preserves calendar day identity and locale on parent rerender', () => {
  const month = new Date(2025, 0, 15)
  const view = render(<Calendar mode="single" month={month} locale={fr} />)
  const day = view.container.querySelector<HTMLButtonElement>('[data-day="15/01/2025"]')
  expect(day).not.toBeNull()
  day?.focus()
  view.rerender(<Calendar mode="single" month={month} locale={fr} />)
  expect(view.container.querySelector('[data-day="15/01/2025"]')).toBe(day)
  expect(day).toHaveFocus()
})
