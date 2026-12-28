import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { NavUser, type NavUserData } from './nav-user'
import { SidebarProvider } from './ui/sidebar'

function avatarFallbacks(): string[] {
  return [...document.querySelectorAll('[data-slot="avatar-fallback"]')].map(
    (node) => node.textContent ?? '',
  )
}

function renderUser(user: NavUserData) {
  render(
    <SidebarProvider>
      <NavUser user={user} />
    </SidebarProvider>,
  )
}

describe('NavUser initials', () => {
  it.each([
    [{ name: 'John Doe', email: 'ada@example.com' }, 'JO'],
    [{ name: 'Jean-Luc', email: 'jl@example.com' }, 'JE'],
    [{ name: 'A1', email: 'x@y.z' }, 'A1'],
    [{ name: 'Émile', email: 'mile@example.com' }, 'ÉM'],
    [{ name: '山田太郎', email: 'taro@example.com' }, '山田'],
    [{ name: 'Иван', email: 'ivan@example.com' }, 'ИВ'],
    [{ name: '', email: 'ada@example.com' }, 'AD'],
    [{ name: '---', email: 'ada@example.com' }, 'U'],
    [{ name: '', email: '' }, 'U'],
    [{ name: 'Émile', email: 'mile@example.com', fallback: 'zz' }, 'zz'],
    [{ name: 'John Doe', email: 'ada@example.com', fallback: '' }, ''],
    [{ name: 'E\u0301mile', email: 'mile@example.com' }, 'ÉM'],
    [{ name: 'Aßmann', email: 'asmann@example.com' }, 'ASS'],
  ] satisfies Array<[NavUserData, string]>)('derives %j as %j', (user, initials) => {
    renderUser(user)

    const shown = avatarFallbacks()
    expect(shown.length).toBeGreaterThan(0)
    for (const value of shown) expect(value).toBe(initials)
    if (user.name) expect(screen.getAllByText(user.name).length).toBeGreaterThan(0)
  })
})
