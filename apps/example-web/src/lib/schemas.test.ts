import { describe, expect, it } from 'vitest'
import {
  createAdminUserSchema,
  createOrgResponseSchema,
  createOrgSchema,
  createTaskSchema,
  loginSchema,
  profileNameSchema,
  signupSchema,
} from './schemas'

describe('loginSchema', () => {
  it('accepts valid credentials', () => {
    expect(loginSchema.safeParse({ email: 'a@b.co', password: 'x' }).success).toBe(true)
  })

  it('rejects bad email / empty password', () => {
    expect(loginSchema.safeParse({ email: 'not-an-email', password: 'x' }).success).toBe(false)
    expect(loginSchema.safeParse({ email: 'a@b.co', password: '' }).success).toBe(false)
  })
})

describe('signupSchema', () => {
  it('accepts name + email + matching password ≥8', () => {
    expect(
      signupSchema.safeParse({
        name: 'Ada',
        email: 'ada@kit.local',
        password: '12345678',
        confirm: '12345678',
      }).success,
    ).toBe(true)
  })

  it('rejects empty name, bad email, short password, mismatch', () => {
    const base = {
      name: 'Ada',
      email: 'ada@kit.local',
      password: '12345678',
      confirm: '12345678',
    }
    expect(signupSchema.safeParse({ ...base, name: '  ' }).success).toBe(false)
    expect(signupSchema.safeParse({ ...base, email: 'nope' }).success).toBe(false)
    expect(signupSchema.safeParse({ ...base, password: 'short', confirm: 'short' }).success).toBe(
      false,
    )
    expect(signupSchema.safeParse({ ...base, confirm: '87654321' }).success).toBe(false)
    expect(signupSchema.safeParse({ ...base, name: 'x'.repeat(81) }).success).toBe(false)
    expect(
      signupSchema.safeParse({ ...base, password: 'x'.repeat(129), confirm: 'x'.repeat(129) })
        .success,
    ).toBe(false)
  })
})

describe('profileNameSchema', () => {
  it('rejects empty/whitespace and overlong names', () => {
    expect(profileNameSchema.safeParse({ name: 'Ada' }).success).toBe(true)
    expect(profileNameSchema.safeParse({ name: '  Ada  ' }).success).toBe(true)
    expect(profileNameSchema.safeParse({ name: '' }).success).toBe(false)
    expect(profileNameSchema.safeParse({ name: '   ' }).success).toBe(false)
    expect(profileNameSchema.safeParse({ name: 'x'.repeat(81) }).success).toBe(false)
  })
})

describe('createTaskSchema', () => {
  it('requires title and accepts visibility', () => {
    expect(
      createTaskSchema.safeParse({
        title: 'Ship',
        description: '',
        visibility: 'shared',
      }).success,
    ).toBe(true)
    expect(
      createTaskSchema.safeParse({
        title: '   ',
        description: '',
        visibility: 'shared',
      }).success,
    ).toBe(false)
    expect(
      createTaskSchema.safeParse({
        title: 'Ship',
        description: '',
        visibility: 'public',
      }).success,
    ).toBe(false)
  })
})

describe('createOrgSchema', () => {
  it('requires name; slug optional', () => {
    expect(createOrgSchema.safeParse({ name: 'Acme' }).success).toBe(true)
    expect(createOrgSchema.safeParse({ name: 'Acme', slug: 'acme' }).success).toBe(true)
    expect(createOrgSchema.safeParse({ name: '  ' }).success).toBe(false)
  })
})

describe('createOrgResponseSchema', () => {
  it('requires org id/kind/status before a me-cache write', () => {
    expect(
      createOrgResponseSchema.safeParse({
        org: {
          id: 'org_1',
          name: 'Acme',
          slug: 'acme',
          kind: 'client',
          status: 'active',
          role: 'owner',
        },
        requestId: 'req_1',
      }).success,
    ).toBe(true)
    expect(
      createOrgResponseSchema.safeParse({
        org: {
          id: '',
          name: 'Acme',
          slug: 'acme',
          kind: 'client',
          status: 'active',
          role: 'owner',
        },
        requestId: 'req_1',
      }).success,
    ).toBe(false)
    expect(
      createOrgResponseSchema.safeParse({
        org: {
          id: 'org_1',
          name: 'Acme',
          slug: 'acme',
          kind: 'client',
          status: 'active',
          role: '',
        },
        requestId: 'req_1',
      }).success,
    ).toBe(false)
  })
})

describe('createAdminUserSchema', () => {
  it('requires email; name optional', () => {
    expect(createAdminUserSchema.safeParse({ email: 'a@b.co' }).success).toBe(true)
    expect(createAdminUserSchema.safeParse({ email: 'a@b.co', name: 'Ada' }).success).toBe(true)
    expect(createAdminUserSchema.safeParse({ email: 'not-email' }).success).toBe(false)
  })
})
