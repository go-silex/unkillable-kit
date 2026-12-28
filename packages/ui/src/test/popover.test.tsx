import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@kit/ui'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it } from 'vitest'

it('portals the popover to the specified container', async () => {
  const user = userEvent.setup()
  const target = render(<div data-testid="portal-target" />).getByTestId('portal-target')
  const { container } = render(
    <Popover>
      <PopoverTrigger>Open</PopoverTrigger>
      <PopoverContent container={target}>
        <PopoverTitle>Details</PopoverTitle>
      </PopoverContent>
    </Popover>,
  )
  await user.click(screen.getByRole('button', { name: 'Open' }))
  const popup = await screen.findByRole('dialog', { name: 'Details' })
  expect(container).not.toContainElement(popup)
  expect(target).toContainElement(popup)
})
