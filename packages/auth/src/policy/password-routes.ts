import { BA_BASE_PATH } from '../better-auth-base-path'

const disabledHandles = new WeakSet<object>()
const passwordPaths = [
  '/sign-in/email',
  '/sign-up/email',
  '/request-password-reset',
  '/reset-password',
  '/change-password',
  '/verify-password',
]

export function disablePasswordRoutes(auth: object): void {
  disabledHandles.add(auth)
}

export function isDisabledPasswordRoute(auth: object, pathname: string): boolean {
  if (!disabledHandles.has(auth)) return false
  const path = pathname
    .replace(/\/{2,}/g, '/')
    .toLowerCase()
    .replace(/\/+$/, '')
  if (!path.startsWith(`${BA_BASE_PATH}/`)) return false
  const route = path.slice(BA_BASE_PATH.length)
  return passwordPaths.includes(route) || /^\/reset-password\/[^/]+$/.test(route)
}
