import { describe, expect, it } from 'vitest'
import { createApp } from '../app'
import { keyScopeRoutes } from '../middleware/authorization'
import { measureFlowsAndTasks } from './d1-flows-tasks.test-support'
import { measureNotificationsAndAdmin } from './d1-notification-admin.test-support'
import { measureOrganizations } from './d1-organization.test-support'
import { measureResources } from './d1-resource-routes.test-support'
import { measureSlack } from './d1-slack.test-support'

it('classifies the ALL registrations that do not have their own route budget', () => {
  const registrations = new Map<string, number>()
  for (const { method, path } of createApp().routes) {
    if (method === 'ALL') registrations.set(path, (registrations.get(path) ?? 0) + 1)
  }
  // Hono uses ALL for middleware too. Compare multiplicities so an added handler
  // cannot hide behind an existing middleware registration with the same path.
  expect(Object.fromEntries(registrations)).toEqual({
    '/*': 7,
    '/api/admin/audit-events': 1,
    '/api/admin/audit-events/*': 1,
    '/api/admin/users': 1,
    '/api/admin/users/*': 1,
    '/api/auth/*': 3, // Mount guard, handled-failure report and handler; measured in the Better Auth suite.
    '/api/changelog/*': 1,
    '/api/demo/*': 1,
    '/api/flows': 3,
    '/api/flows/*': 3,
    '/api/invitations/*': 1,
    '/api/items': 1,
    '/api/items/*': 1,
    '/api/jobs': 1,
    '/api/jobs/*': 1,
    '/api/keys': 1,
    '/api/keys/*': 1,
    '/api/me': 1,
    '/api/modules': 1,
    '/api/modules/*': 1,
    '/api/notes': 1,
    '/api/notes/*': 1,
    '/api/observability/exceptions': 1,
    '/api/observability/spans': 1,
    '/api/tasks': 2,
    '/api/tasks/*': 2,
    '/api/uploads': 1,
    '/api/uploads/*': 1,
  })
})

describe('D1 round trips on authenticated Example API routes', {
  concurrent: false,
  shuffle: false,
}, () => {
  const groups = [
    ['resources', measureResources],
    ['Organizations', measureOrganizations],
    ['Notifications and administration', measureNotificationsAndAdmin],
    ['Flows and tasks', measureFlowsAndTasks],
    ['Slack', measureSlack],
  ] as const
  const measuredByGroup = new Map<string, Set<string>>()

  it.each(groups)('caps %s', async (group, measure) => {
    const measured = new Set<string>()
    await measure(measured)
    measuredByGroup.set(group, measured)
  })

  it('covers every authenticated route and API-key variant', () => {
    // This case consumes the completed cases above; it cannot pass on partial data.
    const missingGroups = groups
      .map(([group]) => group)
      .filter((group) => !measuredByGroup.has(group))
    expect(
      missingGroups,
      'Route coverage requires every measurement case to pass; run the full file',
    ).toEqual([])

    const measured = new Set([...measuredByGroup.values()].flatMap((routes) => [...routes]))
    const routes = createApp().routes.filter(
      ({ method, path }) => method !== 'ALL' && !(method === 'GET' && path === '/health'),
    )
    const expected = new Set(routes.map(({ method, path }) => `${method} ${path}`))
    const keyRoutes = keyScopeRoutes.map(({ method, path }) => `${method} ${path} (api-key)`)
    expect([...measured].sort()).toEqual([...expected, ...keyRoutes].sort())
  })
})
