import { AlertDialog, AlertDialogContent, AlertDialogTitle, AlertDialogTrigger } from '@kit/ui'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it } from 'vitest'

it.each(['custom', 'default'])('portals the alert dialog to the %s target', async (placement) => {
  const user = userEvent.setup()
  const target = placement === 'custom' ? render(<div />).container : undefined
  const { container } = render(
    <AlertDialog>
      <AlertDialogTrigger>Open</AlertDialogTrigger>
      <AlertDialogContent {...(target ? { container: target } : {})}>
        <AlertDialogTitle>Confirm action</AlertDialogTitle>
      </AlertDialogContent>
    </AlertDialog>,
  )
  await user.click(screen.getByRole('button', { name: 'Open' }))
  const popup = await screen.findByRole('alertdialog', { name: 'Confirm action' })
  expect(container).not.toContainElement(popup)
  expect(target ?? document.body).toContainElement(popup)
})
