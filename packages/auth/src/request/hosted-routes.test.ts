import type { MiddlewareHandler } from 'hono'
import type { RouterRoute } from 'hono/types'
import { describe, expect, it } from 'vitest'
import { setup } from './core.fixture'
import {
  handlerOf,
  hasOrganizationGuardBeforeTerminal,
  hostedRoutes,
  inspectHostedRoutes,
  type Routes,
  terminalRoutes,
} from './hosted-routes'

// The previous independent walks are the parity oracle for real Hono registrations.
function oldTerminals(routes: readonly RouterRoute[], policy: Routes) {
  let guarded = false
  return routes.filter((route) => {
    if (policy.guards.has(handlerOf(route))) {
      guarded = true
      return false
    }
    return guarded || !policy.middleware.has(route)
  })
}

function oldLaterOrganization(routes: readonly RouterRoute[], policy: Routes, index: number) {
  for (let i = index + 1; i < routes.length; i++) {
    const guard = policy.guards.get(handlerOf(routes[i]!))
    if (!guard) return false
    if (guard === 'organization') return true
  }
  return false
}

function oldHosted(routes: readonly RouterRoute[], policy: Routes, app: object, orgBound: boolean) {
  const start = routes.findIndex((route) => !policy.middleware.has(route))
  if (start === -1 || !policy.guards.has(handlerOf(routes[start]!))) return null
  let orgGuard = !orgBound
  const declarations = []
  for (let i = start; i < routes.length; i++) {
    const route = routes[i]!
    const guard = policy.guards.get(handlerOf(route))
    if (guard) {
      if (guard === 'organization') orgGuard = true
      continue
    }
    const declaration = policy.declared.get(route)
    if (!orgGuard || declaration?.app !== app) return null
    declarations.push(declaration)
  }
  const [first, ...rest] = declarations
  if (!first) return null
  return {
    platformRole: declarations.every((declaration) => declaration.platformRole),
    headers: new Set(
      [...first.headers].filter((name) =>
        rest.every((declaration) => declaration.headers.has(name)),
      ),
    ),
  }
}

describe('registration classification parity', () => {
  it.each([
    'prefix',
    'unguarded',
    'terminal before guard',
    'terminal after guard',
    'organization after terminal',
    'overlapping declarations',
    'reused handler',
    'guard without terminal',
  ] as const)('matches the prior walks for %s', (composition) => {
    const { app, authorization: auth } = setup()
    const pass: MiddlewareHandler = (_c, next) => next()
    const endpoint: MiddlewareHandler = async (c) => c.text('ok')
    auth.middleware(app, () => app.use('/op', pass))
    switch (composition) {
      case 'prefix':
        auth.hosted(
          app,
          () => app.get('/op', auth.requireAuth, auth.requireOrgContext(), endpoint),
          {
            headers: ['x-one'],
            platformRole: true,
          },
        )
        break
      case 'unguarded':
        auth.hosted(app, () => app.get('/op', endpoint))
        break
      case 'terminal before guard':
        app.all('/op', pass)
        auth.hosted(app, () => app.get('/op', auth.requireOrgContext(), endpoint))
        break
      case 'terminal after guard':
        app.use('/op', auth.requireAuth)
        auth.middleware(app, () => app.all('/op', pass))
        auth.hosted(app, () => app.get('/op', auth.requireOrgContext(), endpoint))
        break
      case 'organization after terminal':
        auth.hosted(app, () => app.get('/op', auth.requireAuth, endpoint, auth.requireOrgContext()))
        break
      case 'overlapping declarations':
        auth.hosted(app, () => app.get('/op', auth.requireOrgContext(), endpoint), {
          headers: ['x-one', 'x-two'],
          platformRole: true,
        })
        auth.hosted(app, () => app.get('/op', endpoint), { headers: ['x-two'] })
        break
      case 'reused handler':
        auth.middleware(app, () => app.use('/other', endpoint))
        app.all('/op', endpoint)
        auth.hosted(app, () => app.get('/op', auth.requireAuth, endpoint))
        break
      case 'guard without terminal':
        app.use('/op', auth.requireAuth, auth.requireOrgContext())
        break
    }
    const policy = hostedRoutes.get(auth)!
    const [matches] = app.router.match('GET', '/op')
    const routes = matches.map(([[, route]]) => route)
    expect(terminalRoutes(routes, policy)).toEqual(oldTerminals(routes, policy))
    for (let index = 0; index < routes.length; index++) {
      expect(hasOrganizationGuardBeforeTerminal(routes, policy, index)).toBe(
        oldLaterOrganization(routes, policy, index),
      )
    }
    for (const orgBound of [false, true]) {
      expect(inspectHostedRoutes(routes, policy, app, orgBound)).toEqual(
        oldHosted(routes, policy, app, orgBound),
      )
      expect(inspectHostedRoutes(routes, policy, {}, orgBound)).toEqual(
        oldHosted(routes, policy, {}, orgBound),
      )
    }
  })
})
