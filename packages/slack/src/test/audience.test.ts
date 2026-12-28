import { describe, expect, it, vi } from 'vitest'
import { createHarness, type FakeSlack, install } from './harness'

const CHANNEL = 'C123'
const MEMBER = 'UPRIVATE123'
const NAME = 'private-member-name-marker'
const EMAIL = 'private-member@example.test'
const ok = { status: 'ok', value: { kind: 'internal_only' } } as const
const unreadable = { status: 'permanent', code: 'audience_unreadable' } as const
const retryable = { status: 'retryable', code: 'audience_unreadable' } as const
const tooLarge = { status: 'permanent', code: 'audience_too_large' } as const

function channel(overrides: Record<string, unknown> = {}) {
  return {
    body: {
      ok: true,
      channel: {
        id: CHANNEL,
        name: 'general',
        is_private: false,
        is_archived: false,
        is_channel: true,
        is_group: false,
        is_im: false,
        is_mpim: false,
        is_member: true,
        is_shared: false,
        ...overrides,
      },
    },
  }
}

function members(ids: string[], next?: string | null, hasMore?: boolean) {
  return {
    body: {
      ok: true,
      members: ids,
      ...(next === undefined ? {} : { response_metadata: { next_cursor: next } }),
      ...(hasMore === undefined ? {} : { has_more: hasMore }),
    },
  }
}

function user(id: string, overrides: Record<string, unknown> = {}) {
  return {
    body: {
      ok: true,
      user: {
        id,
        team_id: 'T1',
        deleted: false,
        is_bot: false,
        is_restricted: false,
        is_ultra_restricted: false,
        name: NAME,
        profile: { email: EMAIL },
        ...overrides,
      },
    },
  }
}

async function setup() {
  const h = await createHarness()
  const ref = await install(h)
  return { ...h, input: { ...ref, slackChannelId: CHANNEL } }
}

function captureLogs() {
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

describe('checkChannelAudience', () => {
  it('accepts an internal channel and its own bot without exposing member details', async () => {
    const h = await setup()
    h.fake.on('conversations.info', channel())
    h.fake.on('conversations.members', members([MEMBER, 'UBOT']))
    h.fake.on('users.info', user(MEMBER))
    h.fake.on('users.info', {
      body: { ok: true, user: { id: 'UBOT', team_id: 'T1', is_bot: true } },
    })
    const logs = captureLogs()
    try {
      const result = await h.slack.checkChannelAudience(h.input)
      expect(result).toEqual(ok)
      const exposed = `${JSON.stringify(result)} ${logs.text()} ${JSON.stringify(h.audit)}`
      for (const secret of [MEMBER, 'UBOT', NAME, EMAIL]) expect(exposed).not.toContain(secret)
    } finally {
      logs.restore()
    }
    expect(h.fake.of('conversations.info')[0]?.form?.channel).toBe(CHANNEL)
    expect(h.fake.of('conversations.members')[0]?.form).toMatchObject({
      channel: CHANNEL,
      limit: '25',
    })
    expect(h.fake.of('users.info').map((call) => call.form?.user)).toEqual([MEMBER, 'UBOT'])
    expect(h.fake.of('chat.postMessage')).toHaveLength(0)
  })

  it.each([
    ['guest member', { is_restricted: true }, 'guest_member'],
    ['single-channel guest', { is_ultra_restricted: true }, 'guest_member'],
    ['member of another workspace', { team_id: 'T2' }, 'external_member'],
    ['foreign guest', { team_id: 'T2', is_restricted: true }, 'external_member'],
    ['external member', { is_external: true }, 'external_member'],
    ['stranger', { is_stranger: true }, 'external_member'],
    ['other bot', { is_bot: true }, 'audience_unreadable'],
    ['deleted member', { deleted: true }, 'audience_unreadable'],
  ])('refuses %s without exposing identity', async (_label, fields, code) => {
    const h = await setup()
    h.fake.on('conversations.info', channel())
    h.fake.on('conversations.members', members([MEMBER]))
    h.fake.on('users.info', user(MEMBER, fields))
    const logs = captureLogs()
    try {
      const result = await h.slack.checkChannelAudience(h.input)
      expect(result).toEqual({ status: 'permanent', code })
      const exposed = `${JSON.stringify(result)} ${logs.text()} ${JSON.stringify(h.audit)}`
      for (const secret of [MEMBER, NAME, EMAIL]) expect(exposed).not.toContain(secret)
    } finally {
      logs.restore()
    }
    expect(h.fake.of('chat.postMessage')).toHaveLength(0)
  })

  it.each([
    'is_shared',
    'is_ext_shared',
    'is_ext_ws_shared',
    'is_org_shared',
    'is_pending_ext_shared',
  ])('refuses a shared channel indicated by %s before listing members', async (flag) => {
    const h = await setup()
    h.fake.on('conversations.info', channel({ [flag]: true }))
    expect(await h.slack.checkChannelAudience(h.input)).toEqual({
      status: 'permanent',
      code: 'external_member',
    })
    expect(h.fake.of('conversations.members')).toHaveLength(0)
    expect(h.fake.of('chat.postMessage')).toHaveLength(0)
  })

  it('fails closed when the channel does not explicitly say it is not shared', async () => {
    const h = await setup()
    h.fake.on('conversations.info', channel({ is_shared: undefined }))
    expect(await h.slack.checkChannelAudience(h.input)).toEqual(retryable)
    expect(h.fake.of('conversations.members')).toHaveLength(0)
  })

  it('follows pagination before looking up members', async () => {
    const h = await setup()
    h.fake.on('conversations.info', channel())
    h.fake.on('conversations.members', members(['U101'], 'page-2'))
    h.fake.on('conversations.members', members(['U102'], null))
    h.fake.on('users.info', user('U101'))
    h.fake.on('users.info', user('U102'))
    expect(await h.slack.checkChannelAudience(h.input)).toEqual(ok)
    const calls = h.fake.calls.filter((call) =>
      ['conversations.members', 'users.info'].includes(call.method),
    )
    expect(calls.map((call) => call.method)).toEqual([
      'conversations.members',
      'conversations.members',
      'users.info',
      'users.info',
    ])
    expect(h.fake.of('conversations.members')[1]?.form).toMatchObject({
      channel: CHANNEL,
      cursor: 'page-2',
      limit: '25',
    })
    expect(h.fake.of('chat.postMessage')).toHaveLength(0)
  })

  it('accepts exactly 25 members on a terminal page', async () => {
    const h = await setup()
    const ids = Array.from({ length: 25 }, (_, index) => `U${100 + index}`)
    h.fake.on('conversations.info', channel())
    h.fake.on('conversations.members', members(ids, ''))
    h.fake.on('users.info', (call) => user(call.form?.user ?? ''))
    expect(await h.slack.checkChannelAudience(h.input)).toEqual(ok)
    expect(h.fake.of('users.info')).toHaveLength(25)
    expect(h.fake.of('conversations.members')[0]?.form?.limit).toBe('25')
  })

  it.each([
    ['25 members with a continuation', 25, 'next'],
    ['more than 25 members', 26, null],
  ])('refuses the member limit reached: %s', async (_label, count, cursor) => {
    const h = await setup()
    const ids = Array.from({ length: count }, (_, index) => `U${100 + index}`)
    h.fake.on('conversations.info', channel())
    h.fake.on('conversations.members', members(ids, cursor))
    expect(await h.slack.checkChannelAudience(h.input)).toEqual(tooLarge)
    expect(h.fake.of('conversations.members')).toHaveLength(1)
    expect(h.fake.of('users.info')).toHaveLength(0)
  })

  it('accepts a terminal third page but refuses a continuation beyond it', async () => {
    for (const lastCursor of [null, 'page-4']) {
      const h = await setup()
      h.fake.on('conversations.info', channel())
      h.fake.on('conversations.members', members(['U101'], 'page-2'))
      h.fake.on('conversations.members', members(['U102'], 'page-3'))
      h.fake.on('conversations.members', members(['U103'], lastCursor))
      h.fake.on('users.info', (call) => user(call.form?.user ?? ''))
      expect(await h.slack.checkChannelAudience(h.input)).toEqual(lastCursor ? tooLarge : ok)
      expect(h.fake.of('conversations.members')).toHaveLength(3)
      expect(h.fake.of('users.info')).toHaveLength(lastCursor ? 0 : 3)
    }
  })

  it.each(['repeated cursor', 'duplicate member', 'has_more without cursor'])(
    'fails closed on %s',
    async (problem) => {
      const h = await setup()
      h.fake.on('conversations.info', channel())
      if (problem === 'has_more without cursor') {
        h.fake.on('conversations.members', members(['U101'], '', true))
      } else {
        h.fake.on('conversations.members', members(['U101'], 'page-2'))
        h.fake.on(
          'conversations.members',
          members(
            [problem === 'duplicate member' ? 'U101' : 'U102'],
            problem === 'repeated cursor' ? 'page-2' : null,
          ),
        )
      }
      expect(await h.slack.checkChannelAudience(h.input)).toEqual(retryable)
      expect(h.fake.of('users.info')).toHaveLength(0)
    },
  )

  it('does not trust a mismatched user lookup', async () => {
    const h = await setup()
    h.fake.on('conversations.info', channel())
    h.fake.on('conversations.members', members([MEMBER]))
    h.fake.on('users.info', user('UOTHER'))
    expect(await h.slack.checkChannelAudience(h.input)).toEqual(retryable)
    expect(h.fake.of('chat.postMessage')).toHaveLength(0)
  })

  it('does not confirm an audience after the installation was replaced during the last lookup', async () => {
    const h = await setup()
    h.fake.on('conversations.info', channel())
    h.fake.on('conversations.members', members([MEMBER]))
    h.fake.on('users.info', async () => {
      await install(h)
      return user(MEMBER)
    })
    expect(await h.slack.checkChannelAudience(h.input)).toEqual(unreadable)
  })

  it.each(['missing_scope', 'not_in_channel'])(
    'keeps %s permanent without provider details',
    async (error) => {
      const h = await setup()
      h.fake.on('conversations.info', channel())
      h.fake.on('conversations.members', { body: { ok: false, error } })
      expect(await h.slack.checkChannelAudience(h.input)).toEqual(unreadable)
      expect(h.fake.of('users.info')).toHaveLength(0)
    },
  )

  it('maps a users.info error and rate limit without leaking provider details', async () => {
    const h = await setup()
    h.fake.on('conversations.info', channel())
    h.fake.on('conversations.members', members([MEMBER]))
    h.fake.on('users.info', {
      body: { ok: false, error: 'user_not_found', name: NAME, email: EMAIL },
    })
    const failure = await h.slack.checkChannelAudience(h.input)
    expect(failure).toEqual(unreadable)

    h.fake.on('conversations.info', channel())
    h.fake.on('conversations.members', members([MEMBER]))
    h.fake.on('users.info', {
      status: 429,
      headers: { 'retry-after': '17' },
      body: { ok: false, error: 'ratelimited', name: NAME, email: EMAIL },
    })
    const limited = await h.slack.checkChannelAudience(h.input)
    expect(limited).toEqual({ ...retryable, retryAfterSeconds: 17 })
    for (const secret of [MEMBER, NAME, EMAIL, 'user_not_found', 'ratelimited']) {
      expect(JSON.stringify([failure, limited, h.audit])).not.toContain(secret)
    }
    expect(h.fake.of('chat.postMessage')).toHaveLength(0)
  })

  it('refuses a cross-org request before any Slack API call', async () => {
    const h = await setup()
    const before = h.fake.calls.length
    expect(await h.slack.checkChannelAudience({ ...h.input, orgId: 'org-b' })).toEqual(unreadable)
    expect(h.fake.calls).toHaveLength(before)
  })
})

describe('checkChannelAudience with the private_workspace_bots policy', () => {
  const POLICY = 'private_workspace_bots'
  const APP_BOT = 'UAPPBOT123'
  const privateChannel = { is_private: true, is_channel: true, is_group: false }
  const guest = { status: 'permanent', code: 'guest_member' } as const
  const external = { status: 'permanent', code: 'external_member' } as const

  /** Answers every lookup: the installation bot, an additional bot, or a full member. */
  function lookups(fake: FakeSlack, appBot: Record<string, unknown> = {}) {
    fake.on('users.info', (call) => {
      const id = call.form?.user ?? ''
      if (id === 'UBOT') return { body: { ok: true, user: { id, team_id: 'T1', is_bot: true } } }
      return id === APP_BOT ? user(id, { is_bot: true, ...appBot }) : user(id)
    })
  }

  it.each([
    ['refused by default', undefined, unreadable],
    ['admitted with the private policy', POLICY, ok],
  ] as const)(
    'an additional workspace bot in a private channel is %s',
    async (_label, policy, expected) => {
      const h = await setup()
      h.fake.on('conversations.info', channel(privateChannel))
      h.fake.on('conversations.members', members([MEMBER, 'UBOT', APP_BOT]))
      lookups(h.fake)
      const logs = captureLogs()
      try {
        const result = await h.slack.checkChannelAudience(h.input, { audiencePolicy: policy })
        expect(result).toEqual(expected)
        const exposed = `${JSON.stringify(result)} ${logs.text()} ${JSON.stringify(h.audit)}`
        for (const secret of [MEMBER, 'UBOT', APP_BOT, NAME, EMAIL]) {
          expect(exposed).not.toContain(secret)
        }
      } finally {
        logs.restore()
      }
      expect(h.fake.of('users.info').map((call) => call.form?.user)).toEqual([
        MEMBER,
        'UBOT',
        APP_BOT,
      ])
      expect(h.fake.of('chat.postMessage')).toHaveLength(0)
    },
  )

  it.each([
    ['an input field equal to the policy, no second argument', POLICY, undefined, unreadable],
    [
      'an input field with a foreign value, no second argument',
      'employees_only',
      undefined,
      unreadable,
    ],
    ['the same input with the policy as second argument', POLICY, { audiencePolicy: POLICY }, ok],
  ] as const)(
    'an additional workspace bot in a private channel: %s',
    async (_label, field, options, expected) => {
      const h = await setup()
      h.fake.on('conversations.info', channel(privateChannel))
      h.fake.on('conversations.members', members([MEMBER, 'UBOT', APP_BOT]))
      lookups(h.fake)
      // An address object forwarded with an extra field of the same name.
      const forwarded = { ...h.input, audiencePolicy: field }
      expect(await h.slack.checkChannelAudience(forwarded, options)).toEqual(expected)
      expect(h.fake.of('chat.postMessage')).toHaveLength(0)
    },
  )

  it('ignores a foreign audiencePolicy field on the input, as before the policy existed', async () => {
    const h = await setup()
    h.fake.on('conversations.info', channel())
    h.fake.on('conversations.members', members([MEMBER, 'UBOT']))
    lookups(h.fake)
    const forwarded = { ...h.input, audiencePolicy: 'employees_only' }
    expect(await h.slack.checkChannelAudience(forwarded)).toEqual(ok)
  })

  it('rechecks the same channel when the caller opts into the audience policy', async () => {
    const h = await setup()
    h.fake.on('conversations.info', channel())
    h.fake.on('conversations.members', members([MEMBER]))
    h.fake.on('users.info', user(MEMBER))
    expect(await h.slack.checkChannelAudience(h.input)).toEqual(ok)

    h.fake.on('conversations.info', channel())
    expect(await h.slack.checkChannelAudience(h.input, { audiencePolicy: POLICY })).toEqual(
      unreadable,
    )
  })

  it.each([
    ['public channel, default contract', {}, undefined, ok],
    ['private channel, default contract', privateChannel, undefined, ok],
    ['private channel, private policy', privateChannel, POLICY, ok],
  ] as const)(
    'accepts full members and the installation bot: %s',
    async (_l, fields, policy, expected) => {
      const h = await setup()
      h.fake.on('conversations.info', channel(fields))
      h.fake.on('conversations.members', members([MEMBER, 'UBOT']))
      lookups(h.fake)
      expect(await h.slack.checkChannelAudience(h.input, { audiencePolicy: policy })).toEqual(
        expected,
      )
    },
  )

  const sharedFlags = [
    'is_shared',
    'is_ext_shared',
    'is_ext_ws_shared',
    'is_org_shared',
    'is_pending_ext_shared',
  ]
  const channelRefusals: Array<[string, Record<string, unknown>, object]> = [
    ['a public channel without an additional bot', {}, unreadable],
    [
      'a legacy private group not marked private',
      { is_channel: false, is_group: true },
      unreadable,
    ],
    ['a private channel the bot is not in', { ...privateChannel, is_member: false }, unreadable],
    ['an archived private channel', { ...privateChannel, is_archived: true }, unreadable],
    [
      'a private channel not marked unshared',
      { ...privateChannel, is_shared: undefined },
      retryable,
    ],
    ...sharedFlags.map((flag): [string, Record<string, unknown>, object] => [
      `a private channel with ${flag}`,
      { ...privateChannel, [flag]: true },
      external,
    ]),
  ]

  it.each(channelRefusals)(
    'refuses %s before listing members',
    async (_label, fields, expected) => {
      const h = await setup()
      h.fake.on('conversations.info', channel(fields))
      expect(await h.slack.checkChannelAudience(h.input, { audiencePolicy: POLICY })).toEqual(
        expected,
      )
      expect(h.fake.of('conversations.members')).toHaveLength(0)
      expect(h.fake.of('users.info')).toHaveLength(0)
      expect(h.fake.of('chat.postMessage')).toHaveLength(0)
    },
  )

  it.each([
    ['a bot of another workspace', { team_id: 'T2' }, external],
    ['an external bot', { is_external: true }, external],
    ['a stranger bot', { is_stranger: true }, external],
    ['a deleted bot', { deleted: true }, unreadable],
    ['a guest marked as a bot', { is_restricted: true }, guest],
    ['a single-channel guest marked as a bot', { is_ultra_restricted: true }, guest],
    ['a bot without a workspace', { team_id: undefined }, retryable],
    ['an account without a bot flag', { is_bot: undefined }, retryable],
  ])('refuses %s without exposing identity', async (_label, fields, expected) => {
    const h = await setup()
    h.fake.on('conversations.info', channel(privateChannel))
    h.fake.on('conversations.members', members([APP_BOT]))
    lookups(h.fake, fields)
    const logs = captureLogs()
    try {
      const result = await h.slack.checkChannelAudience(h.input, { audiencePolicy: POLICY })
      expect(result).toEqual(expected)
      const exposed = `${JSON.stringify(result)} ${logs.text()} ${JSON.stringify(h.audit)}`
      for (const secret of [APP_BOT, NAME, EMAIL]) expect(exposed).not.toContain(secret)
    } finally {
      logs.restore()
    }
    expect(h.fake.of('chat.postMessage')).toHaveLength(0)
  })

  it.each([
    ['a guest', { is_restricted: true }, guest],
    ['a member of another workspace', { team_id: 'T2' }, external],
  ])('does not widen the admitted humans: %s', async (_label, fields, expected) => {
    const h = await setup()
    h.fake.on('conversations.info', channel(privateChannel))
    h.fake.on('conversations.members', members([MEMBER]))
    h.fake.on('users.info', user(MEMBER, fields))
    expect(await h.slack.checkChannelAudience(h.input, { audiencePolicy: POLICY })).toEqual(
      expected,
    )
  })

  it('keeps incomplete reads retryable', async () => {
    const h = await setup()
    h.fake.on('conversations.info', channel(privateChannel))
    h.fake.on('conversations.members', members([APP_BOT], '', true))
    expect(await h.slack.checkChannelAudience(h.input, { audiencePolicy: POLICY })).toEqual(
      retryable,
    )

    h.fake.on('conversations.info', channel(privateChannel))
    h.fake.on('conversations.members', members([APP_BOT]))
    h.fake.on('users.info', {
      status: 429,
      headers: { 'retry-after': '9' },
      body: { ok: false, error: 'ratelimited' },
    })
    expect(await h.slack.checkChannelAudience(h.input, { audiencePolicy: POLICY })).toEqual({
      ...retryable,
      retryAfterSeconds: 9,
    })
  })

  it('keeps the member and page bounds', async () => {
    const h = await setup()
    const ids = Array.from({ length: 26 }, (_, index) => `UBOT${100 + index}`)
    h.fake.on('conversations.info', channel(privateChannel))
    h.fake.on('conversations.members', members(ids, null))
    expect(await h.slack.checkChannelAudience(h.input, { audiencePolicy: POLICY })).toEqual(
      tooLarge,
    )

    h.fake.on('conversations.info', channel(privateChannel))
    h.fake.on('conversations.members', members(['U101'], 'page-2'))
    h.fake.on('conversations.members', members(['U102'], 'page-3'))
    h.fake.on('conversations.members', members(['U103'], 'page-4'))
    expect(await h.slack.checkChannelAudience(h.input, { audiencePolicy: POLICY })).toEqual(
      tooLarge,
    )
    expect(h.fake.of('users.info')).toHaveLength(0)
  })

  it('does not confirm an audience after the installation was replaced during the last lookup', async () => {
    const h = await setup()
    h.fake.on('conversations.info', channel(privateChannel))
    h.fake.on('conversations.members', members([APP_BOT]))
    h.fake.on('users.info', async () => {
      await install(h)
      return user(APP_BOT, { is_bot: true })
    })
    expect(await h.slack.checkChannelAudience(h.input, { audiencePolicy: POLICY })).toEqual(
      unreadable,
    )
  })

  it('refuses a cross-org request before any Slack API call', async () => {
    const h = await setup()
    const before = h.fake.calls.length
    expect(
      await h.slack.checkChannelAudience(
        { ...h.input, orgId: 'org-b' },
        { audiencePolicy: POLICY },
      ),
    ).toEqual(unreadable)
    expect(h.fake.calls).toHaveLength(before)
  })

  it.each(['any_bots', 'PRIVATE_WORKSPACE_BOTS', null, true])(
    'never opts in implicitly: %s is refused before any Slack API call',
    async (policy) => {
      const h = await setup()
      const before = h.fake.calls.length
      const options = { audiencePolicy: policy as never }
      expect(await h.slack.checkChannelAudience(h.input, options)).toEqual(unreadable)
      expect(h.fake.calls).toHaveLength(before)
    },
  )
})
