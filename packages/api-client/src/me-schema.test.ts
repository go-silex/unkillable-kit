import { describe, expect, it } from 'vitest'
import { meResponseSchema } from './me-schema'

const legacy = {
  subject: 'user',
  platformRole: null,
  orgs: [],
  impersonation: null,
  impersonationPermissions: { read: false, write: false },
  requestId: 'request',
}

describe('/api/me representation contract', () => {
  it('accepts existing V1 responses without the additive field', () => {
    expect(meResponseSchema.parse(legacy)).toEqual(legacy)
  })

  it('accepts only read-mode representation state', () => {
    const session = {
      id: 'rep',
      mode: 'read',
      appId: 'example-api',
      organizationId: 'org',
      actor: { id: 'actor' },
      subject: { id: 'subject' },
      startedAt: 1,
      expiresAt: 2,
      active: false,
    }
    const response = { ...legacy, organizationRepresentation: { enabled: false, session } }
    expect(meResponseSchema.parse(response)).toEqual(response)
    expect(
      meResponseSchema.safeParse({
        ...response,
        organizationRepresentation: { enabled: true, session: { ...session, mode: 'write' } },
      }).success,
    ).toBe(false)
  })
})
