import { expect } from 'vitest'
import {
  type SessionRoundTripCeilings,
  sessionRoundTripTests,
} from '../../../../packages/auth/src/test/session-round-trips'
import { DEMO_EMAIL, DEMO_PASSWORD } from '../services/auth'
import { createApiTestContext, TEST_ORIGIN } from './api-fixture'
import { createRouteFixture } from './d1-route-fixture.test-support'

const ceilings: SessionRoundTripCeilings = {
  getSession: 3,
  getSessionRefresh: 4,
  listSessions: 10,
  listSessionsRefresh: 11,
  listAccounts: 10,
  updateUser: 10,
  changePassword: 13,
  changePasswordRevoke: 14,
  verifyPassword: 10,
  signOut: 8,
  revokeSession: 9,
  revokeSessions: 7,
  revokeOtherSessions: 8,
  unlinkAccount: 12,
  postGetSession: 8,
  updateSession: 9,
  changeEmail: 9,
  deleteUser: 9,
  deleteUserCallback: 8,
  linkSocial: 9,
  getAccessToken: 10,
  refreshToken: 10,
  accountInfo: 10,
}

sessionRoundTripTests({
  ceilings,
  organizationDenyCeiling: 1,
  magicLinks: true,
  async createFixture() {
    const { app, env, cookie, probe } = await createRouteFixture(undefined, true)
    return {
      db: env.DB,
      cookie,
      credentials: { email: DEMO_EMAIL, password: DEMO_PASSWORD },
      request: (path, init) => {
        const headers = new Headers(init?.headers)
        headers.set('origin', TEST_ORIGIN)
        return app.request(path, { ...init, headers }, env)
      },
      measure: probe,
    }
  },
  async readMountedApi() {
    const { app, env } = createApiTestContext()
    let api: object | undefined
    app.get('/_test/better-auth-api', (c) => {
      api = c.get('betterAuth')?.api
      return c.body(null, 204)
    })
    expect((await app.request('/_test/better-auth-api', undefined, env)).status).toBe(204)
    if (!api) throw new Error('Example middleware did not bind Better Auth')
    return api
  },
})
