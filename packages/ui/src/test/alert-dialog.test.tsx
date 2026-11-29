import { AlertDialog, AlertDialogContent, AlertDialogTitle, AlertDialogTrigger } from '@kit/ui'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it } from 'vitest'

it.each(['custom', 'default'])('portals the alert dialog to the %s target', async (placement) => {
  const user = userEvent.setup()
  const target = render(<div data-testid="portal-target" />).getByTestId('portal-target')
  const { container } = render(
    <AlertDialog>
      <AlertDialogTrigger>Open</AlertDialogTrigger>
      <AlertDialogContent {...(placement === 'custom' ? { container: target } : {})}>
        <AlertDialogTitle>Confirm action</AlertDialogTitle>
      </AlertDialogContent>
    </AlertDialog>,
  )
  await user.click(screen.getByRole('button', { name: 'Open' }))
  const popup = await screen.findByRole('alertdialog', { name: 'Confirm action' })
  expect(container).not.toContainElement(popup)
  if (placement === 'custom') expect(target).toContainElement(popup)
  else expect(document.body.querySelector(':scope > [data-base-ui-portal]')).toContainElement(popup)
})
