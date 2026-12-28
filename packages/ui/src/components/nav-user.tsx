import { ChevronsUpDownIcon, LogOutIcon } from 'lucide-react'
import type * as React from 'react'
import { Avatar, AvatarFallback, AvatarImage } from './ui/avatar'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from './ui/dropdown-menu'
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem, useSidebar } from './ui/sidebar'

export type NavUserData = {
  name: string
  email: string
  avatar?: string
  /**
   * Exact initials. Wins over derivation and is not rewritten.
   * When omitted: first two letters or digits of the name, otherwise the email.
   */
  fallback?: string
}

function defaultInitials(name: string, email: string): string {
  const source = name || email || 'U'
  const kept = Array.from(source.replace(/[^\p{L}\p{N}]/gu, '').toUpperCase())
    .slice(0, 2)
    .join('')
  return kept || 'U'
}

/**
 * Sidebar footer user menu (sidebar-07).
 * Pass `children` as additional `DropdownMenuItem`s; optional `onLogout`.
 */
export function NavUser({
  user,
  children,
  onLogout,
  logoutLabel = 'Log out',
}: {
  user: NavUserData
  children?: React.ReactNode
  onLogout?: () => void
  logoutLabel?: string
}) {
  const { isMobile } = useSidebar()
  const fallback = user.fallback ?? defaultInitials(user.name, user.email)

  const identity = (
    <>
      <Avatar>
        {user.avatar ? <AvatarImage src={user.avatar} alt={user.name} /> : null}
        <AvatarFallback>{fallback}</AvatarFallback>
      </Avatar>
      <div className="grid flex-1 text-left text-sm leading-tight">
        <span className="truncate font-medium">{user.name}</span>
        <span className="truncate text-xs">{user.email}</span>
      </div>
    </>
  )

  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={<SidebarMenuButton size="lg" className="aria-expanded:bg-muted" />}
          >
            {identity}
            <ChevronsUpDownIcon className="ml-auto size-4" />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            className="w-fit min-w-56"
            side={isMobile ? 'bottom' : 'right'}
            align="end"
            sideOffset={4}
          >
            <DropdownMenuGroup>
              <DropdownMenuLabel className="p-0 font-normal">
                <div className="flex items-center gap-2 px-1 py-1.5 text-left text-sm">
                  {identity}
                </div>
              </DropdownMenuLabel>
            </DropdownMenuGroup>
            {children ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuGroup>{children}</DropdownMenuGroup>
              </>
            ) : null}
            {onLogout ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem onClick={onLogout}>
                  <LogOutIcon />
                  {logoutLabel}
                </DropdownMenuItem>
              </>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      </SidebarMenuItem>
    </SidebarMenu>
  )
}
