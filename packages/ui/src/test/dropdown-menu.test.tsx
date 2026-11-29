import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@kit/ui'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it } from 'vitest'

it.each(['custom', 'default'])('portals the dropdown to the %s container', async (placement) => {
  const user = userEvent.setup()
  const target = render(<div data-testid="portal-target" />).getByTestId('portal-target')
  const { container } = render(
    <DropdownMenu>
      <DropdownMenuTrigger>Open</DropdownMenuTrigger>
      <DropdownMenuContent {...(placement === 'custom' ? { container: target } : {})}>
        <DropdownMenuItem>Settings</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>,
  )
  await user.click(screen.getByRole('button', { name: 'Open' }))
  const menu = await screen.findByRole('menu')
  expect(container).not.toContainElement(menu)
  if (placement === 'custom') expect(target).toContainElement(menu)
  else expect(document.body.querySelector(':scope > [data-base-ui-portal]')).toContainElement(menu)
})
