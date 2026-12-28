import type { JWTPayload } from 'jose'
import { vi } from 'vitest'
import type { SlackInstallationView, SlackSessionActor } from '../types'
import { ACTOR, CLIENT_ID, createHarness, flowParams, type Harness, install, T0 } from './harness'

export type InstalledHarness = Harness & Readonly<{ ref: SlackInstallationView }>

/** A harness with the actor's workspace installed. */
export async function ready(): Promise<InstalledHarness> {
  const h = await createHarness()
  const ref = await install(h)
  return { ...h, ref }
}

/** A confirmed Slack User link, written straight into the table. */
export function link(h: InstalledHarness, slackUserId = 'UOIDC', userId = ACTOR.userId) {
  h.sqlite
    .prepare(
      'INSERT INTO slack_user_links (installation_id, org_id, user_id, team_id, issuer, subject, slack_user_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .run(
      h.ref.installationId,
      ACTOR.orgId,
      userId,
      'T1',
      'https://slack.com',
      slackUserId,
      slackUserId,
      T0,
      T0,
    )
}

/** A `users.info` / `users.lookupByEmail` answer; no `email` means an empty profile. */
export function slackUser(id: string, email?: string, patch: Record<string, unknown> = {}) {
  return {
    body: {
      ok: true,
      user: {
        id,
        team_id: 'T1',
        deleted: false,
        is_bot: false,
        is_app_user: false,
        profile: email === undefined ? {} : { email },
        ...patch,
      },
    },
  }
}

/** Claims Slack signs for `U123` of `T1` at `T0`, spelled out rather than read from the config. */
export function userClaims(nonce: string | null): JWTPayload {
  return {
    iss: 'https://slack.com',
    aud: CLIENT_ID,
    sub: 'U123',
    nonce,
    'https://slack.com/team_id': 'T1',
    iat: T0 / 1000,
    exp: T0 / 1000 + 900,
  }
}

/** Captures every console line until `restore()`, for leak scans. */
export function captureLogs() {
  const lines: string[] = []
  const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) =>
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      lines.push(args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '))
    }),
  )
  return {
    text: () => lines.join('\n'),
    restore() {
      for (const spy of spies) spy.mockRestore()
    },
  }
}

/** Begins an installation flow and returns its `state`. */
export async function begin(h: Harness, actor: SlackSessionActor = ACTOR) {
  const begun = await h.slack.beginAuthorization({ actor, purpose: 'installation' })
  if (begun.status !== 'ok') throw new Error(begun.code)
  return flowParams(begun.value.authorizationUrl).state
}

/** Completes an installation flow; pass `code` to tell its exchange apart from another's. */
export function complete(
  h: Harness,
  state: string,
  actor: SlackSessionActor = ACTOR,
  code = 'install-code',
) {
  return h.slack.completeAuthorization({
    actor,
    purpose: 'installation',
    callback: { state, code },
  })
}

/** The installation row of a harness that holds one. */
export function installationRow(h: Harness) {
  const row = h.sqlite
    .prepare(
      'SELECT generation, status, status_reason, token_ciphertext_json FROM slack_installations',
    )
    .get()
  if (!row || typeof row !== 'object') throw new Error('Expected an installation row')
  return row
}
