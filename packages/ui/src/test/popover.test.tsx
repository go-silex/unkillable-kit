import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@kit/ui'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it } from 'vitest'

it.each(['custom', 'default'])('portals the popover to the %s container', async (placement) => {
  const user = userEvent.setup()
  const target = render(<div data-testid="portal-target" />).getByTestId('portal-target')
  const { container } = render(
    <Popover>
      <PopoverTrigger>Open</PopoverTrigger>
      <PopoverContent {...(placement === 'custom' ? { container: target } : {})}>
        <PopoverTitle>Details</PopoverTitle>
      </PopoverContent>
    </Popover>,
  )
  await user.click(screen.getByRole('button', { name: 'Open' }))
  const popup = await screen.findByRole('dialog', { name: 'Details' })
  expect(container).not.toContainElement(popup)
  if (placement === 'custom') expect(target).toContainElement(popup)
  else expect(document.body.querySelector(':scope > [data-base-ui-portal]')).toContainElement(popup)
})
