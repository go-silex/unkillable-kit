import { describe, expect, it } from 'vitest'
import { createSlack } from './slack'
import { createHarness, GENERATED, INSTALL_REDIRECT } from './test/harness'
import type { SlackOptions } from './types'

function expectInvalid(options: unknown, field: string) {
  let error: unknown
  try {
    createSlack(options as SlackOptions)
  } catch (caught) {
    error = caught
  }
  expect(error).toBeInstanceOf(Error)
  const { message } = error as Error
  expect(message).not.toContain(GENERATED.clientCredential)
  expect(message).toBe(`@kit/slack: invalid configuration (${field})`)
}

describe('Slack construction', () => {
  it.each(['database', 'fetch', 'now', 'audit', 'crypto'] as const)(
    'refuses a missing %s',
    async (field) => {
      const { options } = await createHarness()
      expectInvalid({ ...options, [field]: undefined }, field)
    },
  )

  it('refuses a blank Deployment ID', async () => {
    const { options } = await createHarness()
    expectInvalid({ ...options, deploymentId: '  ' }, 'deploymentId')
  })

  it.each(['clientId', 'clientSecret', 'expectedAppId'] as const)(
    'refuses incomplete OAuth configuration without %s',
    async (field) => {
      const { options } = await createHarness()
      expectInvalid(
        { ...options, oauth: { ...options.oauth, [field]: undefined } },
        `oauth.${field}`,
      )
    },
  )

  it.each([
    ['HTTP', 'http://app.example.test/callback'],
    ['fragment', 'https://app.example.test/callback#fragment'],
    ['userinfo', 'https://operator@app.example.test/callback'],
    ['shared with installation', INSTALL_REDIRECT],
  ])('refuses a User-link redirect URI with %s', async (_label, userLinkRedirectUri) => {
    const { options } = await createHarness()
    expectInvalid(
      { ...options, oauth: { ...options.oauth, userLinkRedirectUri } },
      'oauth.userLinkRedirectUri',
    )
  })

  it.each<{
    label: string
    length: number
    extractable: boolean
    usages: ('encrypt' | 'decrypt')[]
  }>([
    { label: 'extractable', length: 256, extractable: true, usages: ['encrypt', 'decrypt'] },
    { label: '128-bit', length: 128, extractable: false, usages: ['encrypt', 'decrypt'] },
    { label: 'encrypt-only', length: 256, extractable: false, usages: ['encrypt'] },
  ])('refuses an $label AES-GCM key', async ({ length, extractable, usages }) => {
    const { options } = await createHarness()
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length }, extractable, usages)
    expectInvalid({ ...options, keyring: { current: { id: 'key-1', key } } }, 'keyring.current.key')
  })

  it('refuses a key ID with whitespace', async () => {
    const { options } = await createHarness()
    const current = { ...options.keyring.current, id: 'key id' }
    expectInvalid({ ...options, keyring: { current } }, 'keyring.current.id')
  })

  it('refuses identical current and previous key IDs', async () => {
    const { options } = await createHarness()
    const { current } = options.keyring
    expectInvalid({ ...options, keyring: { current, previous: current } }, 'keyring.previous.id')
  })

  it.each([true, null, { guard: true }, { gaurd: () => null }])(
    'refuses the malformed exclusive User-link policy %j',
    async (exclusiveUserLinks) => {
      const { options } = await createHarness()
      expectInvalid({ ...options, exclusiveUserLinks }, 'exclusiveUserLinks')
    },
  )

  it('refuses a non-boolean history flag', async () => {
    const { options } = await createHarness()
    expectInvalid({ ...options, history: 'yes' }, 'history')
  })
})
