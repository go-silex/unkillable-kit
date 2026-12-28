import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { assertNoBaseUiContractErrors, captureRuntimeErrors } from '../../test/capture-errors'
import { Button } from './button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from './dropdown-menu'

describe('DropdownMenu (Base UI contracts)', () => {
  it('opens without Base UI context errors when Label is inside Group', async () => {
    const user = userEvent.setup()
    const errors = await captureRuntimeErrors(async () => {
      render(
        <DropdownMenu>
          <DropdownMenuTrigger render={<Button>Open menu</Button>} />
          <DropdownMenuContent>
            <DropdownMenuGroup>
              <DropdownMenuLabel>Actions</DropdownMenuLabel>
              <DropdownMenuItem>Copy</DropdownMenuItem>
              <DropdownMenuItem>Settings</DropdownMenuItem>
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              <DropdownMenuItem variant="destructive">Delete</DropdownMenuItem>
            </DropdownMenuGroup>
          </DropdownMenuContent>
        </DropdownMenu>,
      )
      await user.click(screen.getByRole('button', { name: 'Open menu' }))
      await screen.findByText('Actions')
    })
    assertNoBaseUiContractErrors(errors)

    expect(await screen.findByText('Actions')).toBeInTheDocument()
    expect(screen.getByText('Copy')).toBeInTheDocument()
  })
})
