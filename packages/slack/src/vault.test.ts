import { Buffer } from 'node:buffer'
import { describe, expect, it } from 'vitest'
import { createSlack } from './slack'
import { aesKey, createHarness, DEPLOYMENT, GENERATED, install, keyring } from './test/harness'
import type { SlackKeyring } from './types'
import { createVault } from './vault'

const coordinates = {
  orgId: 'org-a',
  installationId: 'installation-a',
  teamId: 'T1',
  generation: 1,
}

async function sealedFixture() {
  const keys = await keyring()
  const vault = createVault(keys, crypto, DEPLOYMENT)
  const sealed = await vault.seal(GENERATED.botCredential, coordinates)
  return { keys, vault, sealed }
}

type Envelope = { v: number; alg: string; kid: string; iv: string; ciphertext: string }

function flipByte(encoded: string, offset: number) {
  const bytes = Buffer.from(encoded, 'base64url')
  bytes.writeUInt8(bytes.readUInt8(offset) ^ 1, offset)
  return bytes.toString('base64url')
}

describe('Slack credential vault', () => {
  it('uses the encrypted envelope format, opens the credential, and never repeats an IV across seals', async () => {
    const { vault, sealed } = await sealedFixture()
    const envelope = JSON.parse(sealed) as Envelope
    expect(envelope).toEqual({
      v: 1,
      alg: 'A256GCM',
      kid: 'k1',
      iv: expect.stringMatching(/^[A-Za-z0-9_-]{16}$/),
      ciphertext: expect.stringMatching(/^[A-Za-z0-9_-]+$/),
    })
    expect(Buffer.from(envelope.ciphertext, 'base64url')).toHaveLength(
      Buffer.byteLength(GENERATED.botCredential) + 16,
    )
    expect(sealed).not.toContain(GENERATED.botCredential)
    expect(await vault.open(sealed, coordinates)).toBe(GENERATED.botCredential)
    const again = await vault.seal(GENERATED.botCredential, coordinates)
    expect((JSON.parse(again) as Envelope).iv).not.toBe(envelope.iv)
  })

  it('reads with the previous key after a change and writes only with the current key', async () => {
    const { keys, sealed } = await sealedFixture()
    const current = { id: 'k2', key: await aesKey() }
    const rotated = createVault({ current, previous: keys.current }, crypto, DEPLOYMENT)
    expect(await rotated.open(sealed, coordinates)).toBe(GENERATED.botCredential)
    const next = await rotated.seal(GENERATED.botCredential, coordinates)
    expect((JSON.parse(next) as Envelope).kid).toBe('k2')
    expect(await createVault({ current }, crypto, DEPLOYMENT).open(next, coordinates)).toBe(
      GENERATED.botCredential,
    )
  })

  it('does not try the previous key when the envelope claims the current key ID', async () => {
    const { keys, sealed } = await sealedFixture()
    const current = { id: 'k2', key: await aesKey() }
    const rotated = createVault({ current, previous: keys.current }, crypto, DEPLOYMENT)
    const wrongKid = JSON.stringify({ ...JSON.parse(sealed), kid: 'k2' })
    expect(await rotated.open(wrongKid, coordinates)).toBeNull()
  })

  it('authenticates the key ID even when two IDs refer to the same key material', async () => {
    const { keys, sealed } = await sealedFixture()
    const alias = createVault({ current: { id: 'k2', key: keys.current.key } }, crypto, DEPLOYMENT)
    const changedKid = JSON.stringify({ ...JSON.parse(sealed), kid: 'k2' })
    expect(await alias.open(changedKid, coordinates)).toBeNull()
  })

  it.each<[string, (envelope: Envelope) => string]>([
    ['malformed JSON', () => '{'],
    ['extra field', (e) => JSON.stringify({ ...e, extra: true })],
    ['unsupported version', (e) => JSON.stringify({ ...e, v: 2 })],
    ['unsupported algorithm', (e) => JSON.stringify({ ...e, alg: 'A128GCM' })],
    ['unknown key ID', (e) => JSON.stringify({ ...e, kid: 'unknown' })],
    ['tampered IV', (e) => JSON.stringify({ ...e, iv: flipByte(e.iv, 0) })],
    ['tampered ciphertext', (e) => JSON.stringify({ ...e, ciphertext: flipByte(e.ciphertext, 0) })],
    [
      'tampered tag',
      (e) => {
        const last = Buffer.from(e.ciphertext, 'base64url').length - 1
        return JSON.stringify({ ...e, ciphertext: flipByte(e.ciphertext, last) })
      },
    ],
  ])('refuses an envelope with %s', async (_label, change) => {
    const { vault, sealed } = await sealedFixture()
    expect(await vault.open(change(JSON.parse(sealed)), coordinates)).toBeNull()
  })

  it.each([
    ['Organization', { orgId: 'org-b' }],
    ['installation', { installationId: 'installation-b' }],
    ['workspace', { teamId: 'T2' }],
    ['generation', { generation: 2 }],
  ])('cannot open a credential moved to another %s', async (_label, changed) => {
    const { vault, sealed } = await sealedFixture()
    expect(await vault.open(sealed, { ...coordinates, ...changed })).toBeNull()
  })

  it('cannot open a credential moved to another Deployment even with the same keys', async () => {
    const { keys, sealed } = await sealedFixture()
    const other = createVault(keys, crypto, 'another-deployment')
    expect(await other.open(sealed, coordinates)).toBeNull()
  })

  it('uses the previous key for delivery and stops before Slack when that key is removed', async () => {
    const h = await createHarness()
    const view = await install(h)
    const current = { id: 'k2', key: await aesKey() }
    const post = (keys: SlackKeyring) =>
      createSlack({ ...h.options, keyring: keys }).postMessage({
        orgId: view.orgId,
        installationId: view.installationId,
        generation: view.generation,
        address: { kind: 'channel', slackChannelId: 'C123' },
        message: { text: 'Hello' },
      })
    h.fake.on('chat.postMessage', { body: { ok: true, channel: 'C123', ts: '1.2' } })
    expect(await post({ current, previous: h.options.keyring.current })).toEqual({
      status: 'ok',
      value: { channelId: 'C123', ts: '1.2' },
    })
    expect(await post({ current })).toEqual({ status: 'permanent', code: 'secret_unavailable' })
    expect(h.fake.of('chat.postMessage').map((call) => call.authorization)).toEqual([
      `Bearer ${GENERATED.botCredential}`,
    ])
    expect(await h.slack.installation(view.orgId)).toEqual(view)
  })
})
