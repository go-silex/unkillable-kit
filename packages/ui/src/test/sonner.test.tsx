import { Toaster, toast } from '@kit/ui'
import { act, render, within } from '@testing-library/react'
import { expect, it } from 'vitest'

it('renders a toast from the public API in the Kit Toaster', async () => {
  const { container } = render(<Toaster />)
  const message = 'Changes saved'

  act(() => {
    toast(message)
  })

  expect(await within(container).findByText(message)).toBeVisible()
})
