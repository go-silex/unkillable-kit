import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@kit/ui'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it } from 'vitest'

it.each(['custom', 'default'])('portals the dropdown to the %s container', async (placement) => {
  const user = userEvent.setup()
  const target = placement === 'custom' ? render(<div />).container : undefined
  const { container } = render(
    <DropdownMenu>
      <DropdownMenuTrigger>Open</DropdownMenuTrigger>
      <DropdownMenuContent {...(target ? { container: target } : {})}>
        <DropdownMenuItem>Settings</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>,
  )
  await user.click(screen.getByRole('button', { name: 'Open' }))
  const menu = await screen.findByRole('menu')
  expect(container).not.toContainElement(menu)
  expect(target ?? document.body).toContainElement(menu)
})
