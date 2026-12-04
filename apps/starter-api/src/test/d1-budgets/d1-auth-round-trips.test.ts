import { expect } from 'vitest'
import {
  type SessionRoundTripCeilings,
  sessionRoundTripTests,
} from '../../../../../packages/auth/src/test/session-round-trips'
import { createApp } from '../../app'
import { createStarterHttpFixture, starterTestOrigin } from '../d1-route-fixture'
import { createRouteFixture, routeFixtureCredentials } from './d1-route-budget-fixture'

const ceilings: SessionRoundTripCeilings = {
  getSession: 2,
  getSessionRefresh: 3,
  listSessions: 9,
  listSessionsRefresh: 10,
  listAccounts: 9,
  updateUser: 9,
  changePassword: 10,
  changePasswordRevoke: 14,
  verifyPassword: 9,
  signOut: 7,
  revokeSession: 8,
  revokeSessions: 6,
  revokeOtherSessions: 7,
  unlinkAccount: 11,
  postGetSession: 7,
  updateSession: 8,
  changeEmail: 8,
  deleteUser: 8,
  deleteUserCallback: 7,
  linkSocial: 8,
  getAccessToken: 9,
  refreshToken: 9,
  accountInfo: 9,
}

sessionRoundTripTests({
  ceilings,
  organizationDenyCeiling: 0,
  magicLinks: false,
  async createFixture() {
    const { env, cookie, request, measure } = await createRouteFixture()
    return {
      db: env.DB,
      cookie,
      request,
      credentials: routeFixtureCredentials,
      measure: (route, ceiling, options) =>
        measure(route, ceiling, { ...options, exact: route === 'GET /api/auth/get-session' }),
    }
  },
  async readMountedApi() {
    const { env } = createStarterHttpFixture()
    const app = createApp()
    let api: object | undefined
    app.get('/_test/better-auth-api', (c) => {
      api = c.get('betterAuth')?.api
      return c.body(null, 204)
    })
    const response = await app.request(`${starterTestOrigin}/_test/better-auth-api`, undefined, env)
    expect(response.status).toBe(204)
    if (!api) throw new Error('Starter middleware did not bind Better Auth')
    return api
  },
})
