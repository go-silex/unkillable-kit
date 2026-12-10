import { describe, expect, it, vi } from 'vitest'
import {
  ACTOR,
  createHarness,
  dumpSlackTables,
  flowParams,
  GENERATED,
  type Harness,
  install,
  oauthAccess,
  T0,
} from './test/harness'

const unavailable = { status: 'permanent', code: 'installation_unavailable' } as const
const flowInvalid = { status: 'permanent', code: 'flow_invalid' } as const
const confirmed = { body: { ok: true, revoked: true } } as const

async function begin(h: Harness) {
  const begun = await h.slack.beginAuthorization({ actor: ACTOR, purpose: 'installation' })
  if (begun.status !== 'ok') throw new Error(begun.code)
  return flowParams(begun.value.authorizationUrl).state
}

function complete(h: Harness, state: string) {
  return h.slack.completeAuthorization({
    actor: ACTOR,
    purpose: 'installation',
    callback: { state, code: 'older-code' },
  })
}

/** Holds the first `oauth.v2.access` exchange until `meanwhile` settles; later ones answer at once. */
function pauseFirstExchange(h: Harness, meanwhile: () => Promise<void>): void {
  let held = true
  h.fake.on('oauth.v2.access', async () => {
    if (held) {
      held = false
      await meanwhile()
    }
    return oauthAccess()
  })
}

async function disconnect(h: Harness, view: Awaited<ReturnType<typeof install>>) {
  h.fake.on('auth.revoke', confirmed)
  const done = await h.slack.disconnect({ ...view, actorUserId: ACTOR.userId })
  expect(done).toEqual({ status: 'ok', value: { disconnected: true } })
}

function rows(h: Harness) {
  return {
    installations: h.sqlite.prepare('SELECT id, generation FROM slack_installations').all(),
    transactions: h.sqlite.prepare('SELECT state_hash FROM slack_oauth_transactions').all(),
  }
}

describe('installation callbacks racing a newer installation', () => {
  it('cancels a callback still exchanging its code once a newer installation commits and is disconnected', async () => {
    const h = await createHarness()
    const older = await begin(h)
    pauseFirstExchange(h, async () => disconnect(h, await install(h)))
    expect(await complete(h, older)).toEqual(unavailable)
    expect(rows(h)).toEqual({ installations: [], transactions: [] })
    expect(h.fake.of('oauth.v2.access')).toHaveLength(2)
    expect(h.audit.filter((event) => event.action === 'slack.connected')).toHaveLength(1)
  })

  it('cancels a callback still exchanging its code once a concurrent first install commits', async () => {
    const h = await createHarness()
    const older = await begin(h)
    let newer: Awaited<ReturnType<typeof install>> | undefined
    pauseFirstExchange(h, async () => {
      // Claimed but not committed: the state still cannot be presented again.
      expect(await complete(h, older)).toEqual(flowInvalid)
      newer = await install(h)
    })
    expect(await complete(h, older)).toEqual(unavailable)
    expect(rows(h)).toEqual({
      installations: [{ id: newer?.installationId, generation: 1 }],
      transactions: [],
    })
    expect(h.fake.of('oauth.v2.access')).toHaveLength(2)
  })

  it('cancels a first-install flow written beside a committed installation once it is disconnected', async () => {
    const h = await createHarness()
    const older = await begin(h)
    h.sqlite.exec('CREATE TEMP TABLE opened AS SELECT * FROM slack_oauth_transactions')
    const newer = await install(h)
    // A begin that read no installation may write its flow just after another commit.
    h.sqlite.exec('INSERT INTO slack_oauth_transactions SELECT * FROM opened')
    await disconnect(h, newer)
    h.fake.on('oauth.v2.access', oauthAccess())
    expect(await complete(h, older)).toEqual(flowInvalid)
    expect(rows(h)).toEqual({ installations: [], transactions: [] })
    expect(h.fake.of('oauth.v2.access')).toHaveLength(1)
  })

  it('does not cancel a newer flow when a refused callback returns', async () => {
    const h = await createHarness()
    const older = await begin(h)
    let newer = ''
    pauseFirstExchange(h, async () => {
      await disconnect(h, await install(h))
      newer = await begin(h)
    })
    expect(await complete(h, older)).toEqual(unavailable)
    h.fake.on('oauth.v2.access', oauthAccess())
    expect((await complete(h, newer)).status).toBe('ok')
    expect(rows(h).installations).toHaveLength(1)
  })

  it('refuses a state whose claim crossed the deadline', async () => {
    const h = await createHarness()
    const state = await begin(h)
    const clock = h.options as { now: () => number }
    let reads = 0
    clock.now = () => {
      reads += 1
      // Unexpired for the claim, past the 600 s deadline once the claim returns.
      return reads < 2 ? T0 : T0 + 600_000
    }
    h.fake.on('oauth.v2.access', oauthAccess())
    expect(await complete(h, state)).toEqual(flowInvalid)
    expect(h.fake.of('oauth.v2.access')).toHaveLength(0)
    expect(rows(h).transactions).toHaveLength(0)
  })
})

describe('installation authority lost during OAuth exchange', () => {
  const losses = [
    ['session revoked', 'DELETE FROM "session" WHERE id = ?', ACTOR.sessionId],
    [
      'session expired',
      'UPDATE "session" SET expires_at = (unixepoch() - 1) * 1000 WHERE id = ?',
      ACTOR.sessionId,
    ],
    [
      'session belongs to another User',
      `UPDATE "session" SET user_id = 'user-b' WHERE id = ?`,
      ACTOR.sessionId,
    ],
    [
      'session generation is stale',
      'UPDATE "session" SET credential_generation = 0 WHERE id = ?',
      ACTOR.sessionId,
    ],
    ['User disabled', 'UPDATE "user" SET disabled = 1 WHERE id = ?', ACTOR.userId],
    [
      'Organization inactive',
      `UPDATE "organization" SET status = 'suspended' WHERE id = ?`,
      ACTOR.orgId,
    ],
    ['Role lowered', `UPDATE "member" SET role = 'member' WHERE id = ?`, 'member-a'],
    ['membership removed', 'DELETE FROM "member" WHERE id = ?', 'member-a'],
  ] as const

  it.each(
    losses.flatMap(([loss, statement, id]) =>
      [false, true].map((reinstalling) => ({
        loss,
        statement,
        id,
        reinstalling,
        flow: reinstalling ? 'reinstall' : 'first installation',
      })),
    ),
  )('refuses $loss on $flow', async ({ statement, id, reinstalling }) => {
    const h = await createHarness()
    const existing = reinstalling ? await install(h) : null
    if (existing) {
      h.sqlite
        .prepare(
          'INSERT INTO slack_email_matches (installation_id, org_id, user_id, generation, email_fingerprint, slack_user_id, resolved_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          existing.installationId,
          ACTOR.orgId,
          ACTOR.userId,
          existing.generation,
          'a'.repeat(64),
          'UHINT',
          T0,
        )
      const pending = await h.slack.beginAuthorization({ actor: ACTOR, purpose: 'user_link' })
      expect(pending.status).toBe('ok')
    }
    // The full snapshot includes the existing envelope, generation, hint and unrelated flow.
    const before = dumpSlackTables(h.sqlite)
    const priorAudit = [...h.audit]
    const state = await begin(h)
    h.fake.on('oauth.v2.access', () => {
      h.sqlite.prepare(statement).run(id)
      return oauthAccess({ access_token: `${GENERATED.botCredential}-replacement` })
    })

    expect(await complete(h, state)).toEqual({
      status: 'permanent',
      code: 'installer_authority_lost',
    })
    expect(dumpSlackTables(h.sqlite)).toBe(before)
    expect(h.audit).toEqual([
      ...priorAudit,
      {
        action: 'slack.installation_refused',
        orgId: ACTOR.orgId,
        installationId: existing?.installationId ?? null,
        actorUserId: ACTOR.userId,
        meta: { reason: 'installer_authority_lost' },
      },
    ])
    expect(await complete(h, state)).toEqual(flowInvalid)
    expect(h.audit).toHaveLength(priorAudit.length + 1)
    expect(h.fake.of('oauth.v2.access')).toHaveLength(reinstalling ? 2 : 1)
    expect(h.fake.of('auth.revoke')).toHaveLength(0)
  })

  it('does not expose credentials if the refusal audit sink fails', async () => {
    const audit = vi.fn(async () => {
      throw new Error(GENERATED.botCredential)
    })
    const h = await createHarness({ audit })
    const state = await begin(h)
    h.fake.on('oauth.v2.access', () => {
      h.sqlite.prepare('DELETE FROM "session" WHERE id = ?').run(ACTOR.sessionId)
      return oauthAccess()
    })
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(await complete(h, state)).toEqual({
        status: 'permanent',
        code: 'installer_authority_lost',
      })
      expect(audit).toHaveBeenCalledTimes(1)
      expect(log.mock.calls).toEqual([
        [JSON.stringify({ event: 'slack.audit_failed', action: 'slack.installation_refused' })],
      ])
      expect(dumpSlackTables(h.sqlite)).toBe('[]\n[]\n[]\n[]')
    } finally {
      log.mockRestore()
    }
  })
})
