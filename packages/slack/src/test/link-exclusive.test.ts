import { sql } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import type { SlackExclusiveUserLinks } from '../config'
import { createSlack } from '../slack'
import type { SlackInstallationView, SlackSessionActor } from '../types'
import { userClaims } from './fixtures'
import { ACTOR, createHarness, flowParams, type Harness, install, oidcSigner, T0 } from './harness'

const OTHER: SlackSessionActor = { orgId: 'org-a', userId: 'user-b', sessionId: 'session-b' }
const authorityLost = { status: 'permanent', code: 'link_authority_lost' }
const conflict = { status: 'permanent', code: 'link_conflict' }

type Rig = Readonly<{
  h: Harness
  view: SlackInstallationView
  /** Runs once, after every preliminary read and just before the next batch commits. */
  beforeCommit: (change: () => unknown) => void
  begin: (actor: SlackSessionActor, sub: string, team?: string) => Promise<Flow>
}>
type Flow = Readonly<{
  finish: (during?: () => unknown) => ReturnType<Harness['slack']['completeAuthorization']>
}>

/**
 * Both Users belong to `org-a`; `null` keeps the default, replaceable links. The App and D1
 * share the settable clock, which D1 reads when a statement runs.
 */
async function rig(exclusiveUserLinks: SlackExclusiveUserLinks | null = {}): Promise<Rig> {
  const base = await createHarness()
  let pending: (() => unknown) | null = null
  const { database } = base.options
  const options = {
    ...base.options,
    database: {
      prepare: database.prepare.bind(database),
      async batch(statements) {
        const change = pending
        pending = null
        await change?.()
        return database.batch!(statements)
      },
    } as typeof database,
    ...(exclusiveUserLinks ? { exclusiveUserLinks } : {}),
  }
  const h: Harness = { ...base, options, slack: createSlack(options) }
  h.sqlite
    .prepare(
      "INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES ('member-ab', 'org-a', 'user-b', 'member', 0)",
    )
    .run()
  const view = await install(h)
  h.sqlite.function('unixepoch', { varargs: true }, () => h.clock.now / 1000)
  const { sign } = await oidcSigner(h.fake)
  const answers = new Map<string, () => Promise<string>>()
  h.fake.on('openid.connect.token', async (call) => ({
    body: { ok: true, id_token: await answers.get(call.form!.code!)!(), access_token: 'unused' },
  }))
  return {
    h,
    view,
    beforeCommit: (change) => {
      pending = change
    },
    async begin(actor, sub, team = 'T1') {
      const begun = await h.slack.beginAuthorization({ actor, purpose: 'user_link' })
      if (begun.status !== 'ok') throw new Error(begun.code)
      const { state, nonce } = flowParams(begun.value.authorizationUrl)
      const code = crypto.randomUUID()
      return {
        finish(during) {
          answers.set(code, async () => {
            await during?.()
            return sign({ ...userClaims(nonce), sub, 'https://slack.com/team_id': team })
          })
          return h.slack.completeAuthorization({
            actor,
            purpose: 'user_link',
            callback: { state, code },
          })
        },
      }
    },
  }
}

function links(h: Harness) {
  return h.sqlite
    .prepare('SELECT org_id, user_id, slack_user_id FROM slack_user_links ORDER BY org_id, user_id')
    .all()
    .map((row) => Object.values(row as object).join('/'))
}

function linkedAudits(h: Harness) {
  return h.audit.filter((event) => event.action === 'slack.user_linked').length
}

function addHint({ h, view }: Rig, userId: string) {
  h.sqlite
    .prepare('INSERT INTO slack_email_matches VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(view.installationId, view.orgId, userId, view.generation, 'a'.repeat(64), 'UEMAIL', T0)
}

function hints(h: Harness) {
  return h.sqlite.prepare('SELECT user_id FROM slack_email_matches ORDER BY user_id').pluck().all()
}

const authorityChanges = [
  ['session deleted', "DELETE FROM session WHERE id = 'session-b'"],
  ['session expired', "UPDATE session SET expires_at = 1 WHERE id = 'session-b'"],
  ['credentials rotated', "UPDATE user SET credential_generation = 9 WHERE id = 'user-b'"],
  ['User disabled', "UPDATE user SET disabled = 1 WHERE id = 'user-b'"],
  ['membership removed', "DELETE FROM member WHERE id = 'member-ab'"],
] as const

describe('exclusive User links', () => {
  it('links a plain member and clears only that User’s email hint', async () => {
    const r = await rig()
    addHint(r, 'user-a')
    addHint(r, 'user-b')
    const flow = await r.begin(OTHER, 'U1')
    expect(await flow.finish()).toMatchObject({ status: 'ok', value: { linkedSlackUserId: 'U1' } })
    expect(links(r.h)).toEqual(['org-a/user-b/U1'])
    expect(hints(r.h)).toEqual(['user-a'])
    expect(linkedAudits(r.h)).toBe(1)
  })

  describe.each(['during the exchange', 'just before the write'] as const)('%s', (moment) => {
    async function finishAfter(r: Rig, flow: Flow, change: () => unknown) {
      if (moment === 'during the exchange') return flow.finish(change)
      r.beforeCommit(change)
      return flow.finish()
    }

    it.each([
      ...authorityChanges.map(([label, change]) => [label, change, 'link_authority_lost'] as const),
      [
        'installation disconnecting',
        "UPDATE slack_installations SET status = 'disconnecting', status_reason = 'revocation_requested'",
        'installation_unavailable',
      ],
      [
        'newer generation',
        'UPDATE slack_installations SET generation = 2',
        'installation_unavailable',
      ],
      ['flow canceled', 'DELETE FROM slack_oauth_transactions', 'flow_invalid'],
      [
        'flow expired',
        `UPDATE slack_oauth_transactions SET created_at = ${T0 - 600_000}, expires_at = ${T0}`,
        'flow_invalid',
      ],
    ] as const)('refuses and changes nothing: %s', async (_label, change, code) => {
      const r = await rig()
      addHint(r, 'user-b')
      const flow = await r.begin(OTHER, 'U1')
      const result = await finishAfter(r, flow, () => r.h.sqlite.prepare(change).run())
      expect(result).toEqual({ status: 'permanent', code })
      expect(links(r.h)).toEqual([])
      expect(hints(r.h)).toEqual(['user-b'])
      expect(linkedAudits(r.h)).toBe(0)
    })

    it.each([
      ['the same User, another account', ACTOR, 'U1', ACTOR, 'U2'],
      ['another User, the same account', ACTOR, 'U1', OTHER, 'U1'],
      ['another User, the same account, reversed', OTHER, 'U1', ACTOR, 'U1'],
    ] as const)(
      'keeps the first committed link: %s',
      async (_label, first, firstSub, second, secondSub) => {
        const r = await rig()
        const [winner, loser] = [await r.begin(first, firstSub), await r.begin(second, secondSub)]
        addHint(r, 'user-a')
        addHint(r, 'user-b')
        const result = await finishAfter(r, loser, async () => {
          expect(await winner.finish()).toMatchObject({ status: 'ok' })
        })
        expect(result).toEqual(conflict)
        expect(links(r.h)).toEqual([`org-a/${first.userId}/${firstSub}`])
        expect(hints(r.h)).toEqual(['user-a', 'user-b'].filter((id) => id !== first.userId))
        expect(linkedAudits(r.h)).toBe(1)
      },
    )
  })

  it.each([
    ['during the exchange', 0, 'flow_invalid'],
    ['between the callback and the write', 0, 'flow_invalid'],
    ['between the callback and the write', -1, 'ok'],
  ] as const)(
    'judges the flow deadline when D1 writes: %s, %i ms',
    async (moment, offset, expected) => {
      const r = await rig()
      addHint(r, 'user-b')
      const flow = await r.begin(OTHER, 'U1')
      const elapse = () => {
        r.h.clock.now = T0 + 600_000 + offset
      }
      if (moment !== 'during the exchange') r.beforeCommit(elapse)
      const result = await flow.finish(moment === 'during the exchange' ? elapse : undefined)
      if (expected === 'ok') return expect(result).toMatchObject({ status: 'ok' })
      expect(result).toEqual({ status: 'permanent', code: expected })
      expect(links(r.h)).toEqual([])
      expect(hints(r.h)).toEqual(['user-b'])
      expect(linkedAudits(r.h)).toBe(0)
    },
  )

  it('leaves another Organization’s installation out of the rule', async () => {
    const r = await rig()
    const elsewhere = { ...ACTOR, orgId: 'org-other' }
    await install(r.h, elsewhere, { team: { id: 'T2', name: 'Workspace Two' } })
    expect(await (await r.begin(ACTOR, 'U1')).finish()).toMatchObject({ status: 'ok' })
    expect(await (await r.begin(elsewhere, 'U1', 'T2')).finish()).toMatchObject({ status: 'ok' })
    expect(links(r.h)).toEqual(['org-a/user-a/U1', 'org-other/user-a/U1'])
  })

  it('does not accept a membership of another Organization', async () => {
    const r = await rig()
    const flow = await r.begin(OTHER, 'U1')
    r.h.sqlite.prepare("DELETE FROM member WHERE id = 'member-ab'").run()
    expect(r.h.sqlite.prepare("SELECT 1 FROM member WHERE user_id = 'user-b'").all()).toHaveLength(
      1,
    )
    expect(await flow.finish()).toEqual(authorityLost)
  })

  it('frees both sides after an unlink', async () => {
    const r = await rig()
    await (await r.begin(ACTOR, 'U1')).finish()
    expect(await (await r.begin(ACTOR, 'U1')).finish()).toEqual(conflict)
    await r.h.slack.unlinkUser({ ...r.view, userId: ACTOR.userId })
    expect(await (await r.begin(OTHER, 'U1')).finish()).toMatchObject({ status: 'ok' })
    expect(await (await r.begin(ACTOR, 'U2')).finish()).toMatchObject({ status: 'ok' })
    expect(links(r.h)).toEqual(['org-a/user-a/U2', 'org-a/user-b/U1'])
  })
})

describe('exclusive User-link guard', () => {
  it('is evaluated by the write, for the bound actor', async () => {
    const r = await rig({
      guard: ({ orgId, userId }) =>
        sql`EXISTS (SELECT 1 FROM member WHERE organization_id = ${orgId} AND user_id = ${userId} AND role = 'member')`,
    })
    const flow = await r.begin(OTHER, 'U1')
    r.beforeCommit(() =>
      r.h.sqlite.prepare("UPDATE member SET role = 'admin' WHERE id = 'member-ab'").run(),
    )
    expect(await flow.finish()).toEqual(authorityLost)
    expect(links(r.h)).toEqual([])
    r.h.sqlite.prepare("UPDATE member SET role = 'member' WHERE id = 'member-ab'").run()
    expect(await (await r.begin(OTHER, 'U1')).finish()).toMatchObject({ status: 'ok' })
  })

  it.each([
    ['false', sql`0`],
    ['NULL', sql`NULL`],
  ])('refuses on %s', async (_label, condition) => {
    const r = await rig({ guard: () => condition })
    expect(await (await r.begin(OTHER, 'U1')).finish()).toEqual(authorityLost)
    expect(links(r.h)).toEqual([])
  })

  it('cannot widen the Kit checks with a top-level OR', async () => {
    const r = await rig({ guard: () => sql`0 OR 1` })
    const flow = await r.begin(OTHER, 'U1')
    r.h.sqlite.prepare("DELETE FROM member WHERE id = 'member-ab'").run()
    expect(await flow.finish()).toEqual(authorityLost)
    expect(links(r.h)).toEqual([])
  })

  it('writes nothing when it returns something other than SQL', async () => {
    const r = await rig({ guard: (() => undefined) as never })
    await expect((await r.begin(OTHER, 'U1')).finish()).rejects.toThrow(TypeError)
    expect(links(r.h)).toEqual([])
  })
})

describe('default User links', () => {
  it('still replaces a User’s link and lets two Users share an account', async () => {
    const r = await rig(null)
    await (await r.begin(ACTOR, 'U1')).finish()
    expect(await (await r.begin(ACTOR, 'U2')).finish()).toMatchObject({ status: 'ok' })
    expect(await (await r.begin(OTHER, 'U2')).finish()).toMatchObject({ status: 'ok' })
    expect(links(r.h)).toEqual(['org-a/user-a/U2', 'org-a/user-b/U2'])
  })

  it.each(authorityChanges)('still leaves authority to the App: %s', async (_label, change) => {
    const r = await rig(null)
    const flow = await r.begin(OTHER, 'U1')
    expect(await flow.finish(() => r.h.sqlite.prepare(change).run())).toMatchObject({
      status: 'ok',
    })
  })
})
