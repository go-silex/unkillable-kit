import type { InferenceBinding, InferenceRunInputs, InferenceRunOptions } from '@kit/infer'
import {
  advanceIncidents,
  EMPTY_INCIDENT_BOOK,
  type ExceptionGroup,
  type ExceptionOccurrence,
  groupExceptions,
  readIncidentPolicy,
} from '@kit/production-alerts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createIncidentDiagnoser,
  type DiagnosableGroup,
  type IncidentDiagnosisOptions,
} from './diagnose'
import { exceptionFingerprint } from './index'

// Synthetic values only: no real Organization, release, gateway or model.
const SCOPE = { orgId: 'org-a', service: 'example-api', environment: 'production' }
const RELEASE = 'v1.4.2'
const START = '2026-01-01T00:00:00.000Z'
const END = '2026-01-01T00:05:00.000Z'

type Call = { model: string; inputs: InferenceRunInputs; options: InferenceRunOptions }

/** Local synthetic Workers AI binding: records each call and answers like the gateway. */
function localBinding(
  answer: () => Response | Promise<Response>,
): InferenceBinding & { calls: Call[] } {
  const calls: Call[] = []
  return {
    calls,
    run: async (model, inputs, options) => {
      calls.push({ model, inputs, options })
      return answer()
    },
  }
}

function chat(content: string, tokens = 120): Response {
  return new Response(
    JSON.stringify({ choices: [{ message: { content } }], usage: { total_tokens: tokens } }),
    { status: 200 },
  )
}

const VALID = {
  cause: 'release-change',
  confidence: 'medium',
  check: 'inspect-location',
  location: 'api.auth',
}

function options(
  binding: InferenceBinding,
  overrides: Partial<IncidentDiagnosisOptions> = {},
): IncidentDiagnosisOptions {
  return {
    binding,
    infer: {
      gatewayId: 'gateway-test',
      profiles: [
        { name: 'diagnose', collectLog: false },
        { name: 'logged', collectLog: true },
      ],
    },
    profile: 'diagnose',
    maxOutputTokens: 300,
    maxCalls: 5,
    maxTotalTokens: 20_000,
    sources: [
      {
        ...SCOPE,
        release: RELEASE,
        candidates: [
          { location: 'api.auth', runtime: 'server' },
          { location: 'api.tasks', runtime: 'server' },
        ],
      },
    ],
    ...overrides,
  }
}

async function occurrence(
  minute: number,
  overrides: Partial<ExceptionOccurrence> = {},
): Promise<ExceptionOccurrence> {
  const fingerprint = await exceptionFingerprint({
    serviceName: SCOPE.service,
    runtime: 'server',
    errorType: 'TypeError',
    location: 'api.auth',
  })
  return {
    ...SCOPE,
    observedAt: new Date(Date.parse(START) + minute * 60_000).toISOString(),
    fingerprint,
    errorType: 'TypeError',
    runtime: 'server',
    release: RELEASE,
    ...overrides,
  }
}

/** A real `kit.exception` group from `@kit/production-alerts`. */
async function realGroup(): Promise<ExceptionGroup> {
  const occurrences = await Promise.all([0, 1, 2].map((minute) => occurrence(minute)))
  const { groups } = groupExceptions(
    occurrences,
    { start: START, end: END },
    {
      maxGroupsPerScope: 10,
      maxReleases: 4,
    },
  )
  expect(groups).toHaveLength(1)
  return groups[0]!
}

let consoleSpies: ReturnType<typeof vi.spyOn>[] = []
beforeEach(() => {
  consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) =>
    vi.spyOn(console, method).mockImplementation(() => undefined),
  )
})
afterEach(() => {
  // Nothing about the prompt, the answer or the evidence is logged.
  for (const spy of consoleSpies) {
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
  }
})

describe('createIncidentDiagnoser', () => {
  it('is disabled without options and calls nothing (opt-out)', async () => {
    const outcome = await createIncidentDiagnoser(undefined).diagnose(await realGroup())
    expect(outcome).toEqual({ status: 'disabled' })
  })

  it('diagnoses a real group through @kit/infer with the non-logging profile and bounds', async () => {
    const binding = localBinding(() => chat(JSON.stringify(VALID)))
    const outcome = await createIncidentDiagnoser(options(binding)).diagnose(await realGroup())
    expect(outcome).toEqual({
      status: 'diagnosed',
      advisory: true,
      release: RELEASE,
      diagnosis: {
        hypothesis: {
          cause: 'release-change',
          statement: 'A change shipped in example-api v1.4.2 raises TypeError at api.auth.',
        },
        confidence: 'medium',
        verification: {
          check: 'inspect-location',
          step: 'Review the code identified by api.auth (server) in v1.4.2 for a path that can raise TypeError.',
        },
        location: { location: 'api.auth', runtime: 'server' },
      },
      tokens: 120,
    })
    expect(binding.calls).toHaveLength(1)
    const [call] = binding.calls
    expect(call!.model).toBe('dynamic/diagnose')
    expect(call!.options).toEqual({
      gateway: { id: 'gateway-test', collectLog: false },
      returnRawResponse: true,
    })
    expect(call!.inputs.max_tokens).toBe(300)
    const prompt = call!.inputs.messages[0]!.content
    const evidence = JSON.parse(prompt.slice(prompt.indexOf('evidence: ') + 10))
    // Only the fingerprint-confirmed candidate is offered; no Organization id or fingerprint.
    expect(evidence).toEqual({
      service: 'example-api',
      environment: 'production',
      release: RELEASE,
      releaseOccurrences: 3,
      releaseFirstObservedAt: START,
      releaseLastObservedAt: '2026-01-01T00:02:00.000Z',
      errorTypes: ['TypeError'],
      runtimes: ['server'],
      candidates: [{ location: 'api.auth', runtime: 'server' }],
    })
    expect(prompt).not.toContain('org-a')
  })

  it('reaches diagnosis from an opened incident without delaying its notification', async () => {
    const occurrences = await Promise.all([0, 1].map((minute) => occurrence(minute)))
    const step = advanceIncidents(
      EMPTY_INCIDENT_BOOK,
      {
        start: START,
        end: END,
        scopes: [
          {
            ...SCOPE,
            series: { coverage: 'complete', invocations: 100, http5xx: 0, failures: 0 },
            exceptions: 'complete',
          },
        ],
        exceptions: occurrences,
      },
      readIncidentPolicy({}),
      END,
    )
    const opened = step.transitions.find((t) => t.kind === 'opened' && t.signal === 'exception')
    const incident = step.book.incidents.find((i) => i.id === opened?.incidentId)
    expect(incident?.exceptions).not.toBeNull()

    // Executor form: the shared tsconfig lib predates `Promise.withResolvers`.
    let reply: (response: Response) => void = () => undefined
    const answered = new Promise<Response>((resolve) => {
      reply = resolve
    })
    const binding = localBinding(() => answered)
    const delivered: string[] = []
    // Notification first, synchronously; the diagnosis runs beside it (for example `waitUntil`).
    delivered.push(opened!.id)
    const pending = createIncidentDiagnoser(options(binding)).diagnose({
      scope: incident!.scope,
      fingerprint: incident!.fingerprint!,
      ...incident!.exceptions!,
    })
    expect(delivered).toEqual([opened!.id])
    await vi.waitFor(() => expect(binding.calls).toHaveLength(1))
    reply(chat(JSON.stringify({ ...VALID, check: 'compare-releases', location: null })))
    expect(await pending).toMatchObject({ status: 'diagnosed', diagnosis: { location: null } })
  })

  it('refuses locally once the call or token bound is spent, without a call', async () => {
    const group = await realGroup()
    const binding = localBinding(() => chat(JSON.stringify(VALID)))
    const once = createIncidentDiagnoser(options(binding, { maxCalls: 1 }))
    expect((await once.diagnose(group)).status).toBe('diagnosed')
    expect(await once.diagnose(group)).toEqual({ status: 'budget-refused', by: 'local' })
    const small = createIncidentDiagnoser(options(binding, { maxTotalTokens: 400 }))
    expect(await small.diagnose(group)).toEqual({ status: 'budget-refused', by: 'local' })
    expect(binding.calls).toHaveLength(1)
  })

  it('reports a gateway budget refusal (429)', async () => {
    const binding = localBinding(() => new Response('{}', { status: 429 }))
    const outcome = await createIncidentDiagnoser(options(binding)).diagnose(await realGroup())
    expect(outcome).toEqual({ status: 'budget-refused', by: 'gateway' })
  })

  it('keeps a failed call charged so failures cannot exceed the call bound', async () => {
    const binding = localBinding(() => new Response('{}', { status: 502 }))
    const diagnoser = createIncidentDiagnoser(options(binding, { maxCalls: 2 }))
    const group = await realGroup()
    expect(await diagnoser.diagnose(group)).toEqual({
      status: 'unavailable',
      code: 'GATEWAY_EXHAUSTED',
    })
    expect(await diagnoser.diagnose(group)).toMatchObject({ status: 'unavailable' })
    expect(await diagnoser.diagnose(group)).toEqual({ status: 'budget-refused', by: 'local' })
    expect(binding.calls).toHaveLength(2)
  })

  it('maps a thrown upstream timeout to unavailable', async () => {
    const binding = localBinding(() => {
      throw new DOMException('late', 'TimeoutError')
    })
    const outcome = await createIncidentDiagnoser(options(binding)).diagnose(await realGroup())
    expect(outcome).toEqual({ status: 'unavailable', code: 'TIMEOUT' })
  })

  it('rejects a connector-malformed answer as unavailable', async () => {
    const binding = localBinding(() => new Response('not json', { status: 200 }))
    const outcome = await createIncidentDiagnoser(options(binding)).diagnose(await realGroup())
    expect(outcome).toEqual({ status: 'unavailable', code: 'MALFORMED_ANSWER' })
  })

  it('rejects an answer whose reported tokens exceed the reservation', async () => {
    const binding = localBinding(() => chat(JSON.stringify(VALID), 50_000))
    const diagnoser = createIncidentDiagnoser(options(binding, { maxTotalTokens: 51_000 }))
    const group = await realGroup()
    expect(await diagnoser.diagnose(group)).toEqual({ status: 'rejected', reason: 'token-ceiling' })
    // The real spend is charged: the next call no longer fits.
    expect(await diagnoser.diagnose(group)).toEqual({ status: 'budget-refused', by: 'local' })
  })

  it.each([
    [
      'compare-releases',
      "Compare this incident's TypeError occurrences in example-api v1.4.2 with the release deployed before it.",
    ],
    [
      'correlate-rollout',
      'Check whether the first occurrence at 2026-01-01T00:00:00.000Z follows the rollout of example-api v1.4.2 to production.',
    ],
    [
      'reproduce-error-type',
      'Reproduce a TypeError on the server runtime of example-api v1.4.2 outside production.',
    ],
  ])('words the %s check itself from evidence tokens', async (check, step) => {
    const binding = localBinding(() => chat(JSON.stringify({ ...VALID, check, location: null })))
    const outcome = await createIncidentDiagnoser(options(binding)).diagnose(await realGroup())
    expect(outcome).toMatchObject({
      status: 'diagnosed',
      diagnosis: { verification: { check, step } },
    })
  })

  it.each([
    [
      'configuration',
      'The configuration of example-api in production differs from what v1.4.2 expects at api.auth, raising TypeError.',
    ],
    [
      'dependency-failure',
      'A dependency that example-api v1.4.2 calls at api.auth fails, and the failure surfaces as TypeError.',
    ],
    [
      'resource-limit',
      'A server runtime limit is reached in example-api v1.4.2 at api.auth, surfacing as TypeError.',
    ],
    [
      'unexpected-input',
      'Input that example-api v1.4.2 does not expect reaches the failing code at api.auth and raises TypeError.',
    ],
  ])('words the %s hypothesis itself from evidence tokens', async (cause, statement) => {
    const binding = localBinding(() => chat(JSON.stringify({ ...VALID, cause })))
    const outcome = await createIncidentDiagnoser(options(binding)).diagnose(await realGroup())
    expect(outcome).toMatchObject({
      status: 'diagnosed',
      diagnosis: { hypothesis: { cause, statement } },
    })
  })

  it('words a browser-compatibility hypothesis for a browser group only', async () => {
    const fingerprint = await exceptionFingerprint({
      serviceName: 'example-web',
      runtime: 'browser',
      errorType: 'TypeError',
      location: 'web.route-error',
    })
    const occurrences = await Promise.all(
      [0, 1].map((minute) =>
        occurrence(minute, { service: 'example-web', runtime: 'browser', fingerprint }),
      ),
    )
    const [group] = groupExceptions(
      occurrences,
      { start: START, end: END },
      {
        maxGroupsPerScope: 10,
        maxReleases: 4,
      },
    ).groups
    const answer = JSON.stringify({
      ...VALID,
      cause: 'browser-compatibility',
      check: 'reproduce-error-type',
      location: null,
    })
    const outcome = await createIncidentDiagnoser(
      options(
        localBinding(() => chat(answer)),
        {
          sources: [
            {
              ...SCOPE,
              service: 'example-web',
              release: RELEASE,
              candidates: [{ location: 'web.route-error', runtime: 'browser' }],
            },
          ],
        },
      ),
    ).diagnose(group!)
    expect(outcome).toMatchObject({
      status: 'diagnosed',
      diagnosis: {
        hypothesis: {
          statement:
            'A browser feature that example-web v1.4.2 relies on is missing for some clients, raising TypeError.',
        },
      },
    })
    const server = await createIncidentDiagnoser(
      options(localBinding(() => chat(answer))),
    ).diagnose(await realGroup())
    expect(server).toEqual({ status: 'rejected', reason: 'malformed-output' })
  })

  it.each([
    ['prose around the object', `Sure: ${JSON.stringify(VALID)}`],
    ['a fenced block', `\`\`\`json\n${JSON.stringify(VALID)}\n\`\`\``],
    ['an extra field', JSON.stringify({ ...VALID, action: 'rollback' })],
    ['a missing field', JSON.stringify({ ...VALID, check: undefined })],
    ['free hypothesis text', JSON.stringify({ ...VALID, hypothesis: 'Run git status.' })],
    ['free verification text', JSON.stringify({ ...VALID, verification: 'Open 10.0.0.1' })],
    ['an unknown cause', JSON.stringify({ ...VALID, cause: 'see https://example.test' })],
    ['an unknown check', JSON.stringify({ ...VALID, check: 'rollback-release' })],
    ['an unknown confidence', JSON.stringify({ ...VALID, confidence: 'certain' })],
    ['an invented location', JSON.stringify({ ...VALID, location: 'api.billing' })],
    [
      'an allowlisted but unconfirmed location',
      JSON.stringify({ ...VALID, location: 'api.tasks' }),
    ],
    ['a path as a location', JSON.stringify({ ...VALID, location: 'src/auth.ts' })],
    ['a location check without a location', JSON.stringify({ ...VALID, location: null })],
    ['an array', JSON.stringify([VALID])],
  ])('rejects malformed output: %s', async (_name, text) => {
    const binding = localBinding(() => chat(text))
    const outcome = await createIncidentDiagnoser(options(binding)).diagnose(await realGroup())
    expect(outcome).toEqual({ status: 'rejected', reason: 'malformed-output' })
  })
})

describe('evidence scope', () => {
  async function promptFor(group: DiagnosableGroup, release?: string) {
    const binding = localBinding(() =>
      chat(JSON.stringify({ ...VALID, check: 'correlate-rollout', location: null })),
    )
    const outcome = await createIncidentDiagnoser(options(binding)).diagnose(group, { release })
    return { outcome, prompt: binding.calls[0]?.inputs.messages[0]?.content }
  }

  it.each<[string, (group: ExceptionGroup) => unknown]>([
    ['an empty group', (group) => ({ ...group, count: 0 })],
    ['no release', (group) => ({ ...group, releases: [] })],
    [
      'a malformed Organization id',
      (group) => ({ ...group, scope: { ...group.scope, orgId: 'a b' } }),
    ],
    ['a malformed fingerprint', (group) => ({ ...group, fingerprint: 'ZZ' })],
    ['a free-text error type', (group) => ({ ...group, errorTypes: ['Error: user@example.test'] })],
    ['an unknown runtime', (group) => ({ ...group, runtimes: ['edge'] })],
    [
      'a non-canonical timestamp',
      (group) => ({
        ...group,
        releases: [{ ...group.releases[0]!, firstObservedAt: '2026-01-01' }],
      }),
    ],
    ['no group at all', () => null],
  ])('returns no-evidence without a call for %s', async (_name, change) => {
    const { outcome, prompt } = await promptFor(change(await realGroup()) as DiagnosableGroup)
    expect(outcome).toEqual({ status: 'no-evidence' })
    expect(prompt).toBeUndefined()
  })

  it('returns no-evidence for a release the group did not see or a malformed one', async () => {
    const group = await realGroup()
    expect((await promptFor(group, 'v9.9.9')).outcome).toEqual({ status: 'no-evidence' })
    expect((await promptFor(group, 'v1 2')).outcome).toEqual({ status: 'no-evidence' })
  })

  it('never offers candidates of another Organization, environment or release', async () => {
    const group = await realGroup()
    for (const scope of [
      { ...group.scope, orgId: 'org-b' },
      { ...group.scope, environment: 'staging' },
    ]) {
      const { prompt } = await promptFor({ ...group, scope })
      expect(prompt).toContain('"candidates":[]')
    }
    const twoReleases = {
      ...group,
      count: 4,
      releases: [
        ...group.releases,
        { release: 'v1.5.0', count: 1, firstObservedAt: END, lastObservedAt: END },
      ],
    }
    const { prompt } = await promptFor(twoReleases)
    expect(prompt).toContain('"release":"v1.5.0"')
    // Only the selected release's counts: no group total from which another release follows.
    expect(prompt).toContain('"releaseOccurrences":1,')
    expect(prompt).not.toMatch(/"(groupOccurrences|truncated|count)"|:4[,}]/)
    expect(prompt).toContain('"candidates":[]')
    expect((await promptFor(twoReleases, RELEASE)).prompt).toContain('"location":"api.auth"')
  })

  it('reads only declared fields, so extra group content never reaches the prompt', async () => {
    const group = { ...(await realGroup()), stack: 'at secret (src/a.ts:1)', user: 'u@x.test' }
    const { prompt } = await promptFor(group)
    expect(prompt).not.toMatch(/secret|src\/a\.ts|u@x\.test/)
  })
})

describe('configuration', () => {
  const binding = localBinding(() => chat('{}'))
  it.each<[string, Partial<IncidentDiagnosisOptions>]>([
    ['a logging profile', { profile: 'logged' }],
    ['an unknown profile', { profile: 'other' }],
    ['a bad gateway id', { infer: { gatewayId: 'a/b', profiles: [] } }],
    ['no binding', { binding: undefined as unknown as InferenceBinding }],
    ['a zero call bound', { maxCalls: 0 }],
    ['too many calls', { maxCalls: 101 }],
    ['a fractional token cap', { maxOutputTokens: 1.5 }],
    ['too large a token cap', { maxOutputTokens: 1025 }],
    ['no token budget', { maxTotalTokens: 0 }],
    ['sources that are not a list', { sources: {} as never }],
    [
      'a path as a location',
      {
        sources: [
          { ...SCOPE, release: RELEASE, candidates: [{ location: 'src/a.ts', runtime: 'server' }] },
        ],
      },
    ],
    [
      'an unknown runtime',
      {
        sources: [
          {
            ...SCOPE,
            release: RELEASE,
            candidates: [{ location: 'api.auth', runtime: 'edge' as never }],
          },
        ],
      },
    ],
    [
      'a duplicated candidate',
      {
        sources: [
          {
            ...SCOPE,
            release: RELEASE,
            candidates: [
              { location: 'api.auth', runtime: 'server' },
              { location: 'api.auth', runtime: 'server' },
            ],
          },
        ],
      },
    ],
    ['a malformed release', { sources: [{ ...SCOPE, release: 'v 1', candidates: [] }] }],
    [
      'a duplicated entry',
      {
        sources: [
          { ...SCOPE, release: RELEASE, candidates: [] },
          { ...SCOPE, release: RELEASE, candidates: [] },
        ],
      },
    ],
  ])('throws a TypeError for %s', (_name, overrides) => {
    expect(() => createIncidentDiagnoser(options(binding, overrides))).toThrow(TypeError)
  })

  it('names no configured value in its errors', () => {
    expect(() =>
      createIncidentDiagnoser(
        options(binding, {
          infer: { gatewayId: 'gateway-test', profiles: [] },
          profile: 'diagnose',
        }),
      ),
    ).toThrow(/^diagnosis profile is not configured$/)
  })

  it('uses a frozen copy of the configuration', async () => {
    const sources = [
      {
        ...SCOPE,
        release: RELEASE,
        candidates: [{ location: 'api.auth', runtime: 'server' as const }],
      },
    ]
    const infer = { gatewayId: 'gateway-test', profiles: [{ name: 'diagnose', collectLog: false }] }
    const local = localBinding(() => chat(JSON.stringify(VALID)))
    const diagnoser = createIncidentDiagnoser(options(local, { infer, sources }))
    sources[0]!.candidates[0]!.location = 'api.tasks'
    infer.profiles[0]!.collectLog = true
    expect((await diagnoser.diagnose(await realGroup())).status).toBe('diagnosed')
    expect(local.calls[0]!.options.gateway.collectLog).toBe(false)
  })
})
