import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { ToggleGroup, ToggleGroupItem } from './toggle-group'

function AlignGroup({ orientation }: { orientation?: 'horizontal' | 'vertical' }) {
  return (
    <ToggleGroup aria-label="Align" orientation={orientation}>
      <ToggleGroupItem value="left">Left</ToggleGroupItem>
      <ToggleGroupItem value="center">Center</ToggleGroupItem>
      <ToggleGroupItem value="right">Right</ToggleGroupItem>
    </ToggleGroup>
  )
}

describe('ToggleGroup keyboard orientation', () => {
  it.each([
    {
      orientation: undefined,
      moves: '{ArrowRight}',
      back: '{ArrowLeft}',
      ignores: '{ArrowDown}',
    },
    {
      orientation: 'horizontal' as const,
      moves: '{ArrowRight}',
      back: '{ArrowLeft}',
      ignores: '{ArrowDown}',
    },
    {
      orientation: 'vertical' as const,
      moves: '{ArrowDown}',
      back: '{ArrowUp}',
      ignores: '{ArrowRight}',
    },
  ])(
    '$orientation moves focus on $moves and ignores $ignores',
    async ({ orientation, moves, back, ignores }) => {
      const user = userEvent.setup()
      render(<AlignGroup orientation={orientation} />)
      const first = screen.getByRole('button', { name: 'Left' })
      const second = screen.getByRole('button', { name: 'Center' })

      await user.tab()
      expect(first).toHaveFocus()

      await user.keyboard(ignores)
      expect(first).toHaveFocus()

      await user.keyboard(moves)
      expect(second).toHaveFocus()

      await user.keyboard(ignores)
      expect(second).toHaveFocus()

      await user.keyboard(back)
      expect(first).toHaveFocus()
    },
  )
})
