#!/usr/bin/env bun
import assert from 'node:assert/strict'
import { runProductionAlerts } from './production-alerts/run'

const now = new Date('2026-03-10T12:00:00.000Z')
const defaultStart = '2026-03-10T11:38:00.000Z'
const end = '2026-03-10T11:58:00.000Z'
const worker = { name: 'example-worker', label: 'Example API' }
const database = { id: '00000000-0000-0000-0000-000000000001', label: 'Example Database' }
const targets = { workers: [worker], databases: [database] }
const env = {
  PRODUCTION_ALERTS_CF_ACCOUNT_ID: 'a'.repeat(32),
  PRODUCTION_ALERTS_CF_TOKEN: ['fixture', 'cf'].join(':'),
  SLACK_FLINT_BOT_TOKEN: ['fixture', 'slack'].join(':'),
  SLACK_CHANNEL_BUGS_ALERT: 'C123456789',
}
const rawText = 'private fixture: SELECT email FROM example_users; <!channel>'
const privateValues = [
  env.PRODUCTION_ALERTS_CF_ACCOUNT_ID,
  env.PRODUCTION_ALERTS_CF_TOKEN,
  env.SLACK_FLINT_BOT_TOKEN,
  database.id,
  'SELECT email FROM example_users',
  '<!channel>',
]
const providerDetails = privateValues.join(' ')
const httpLine = /Example API: 5 HTTP 5xx responses/
const d1ErrorLine = /Example API: 1 D1 overload or reset logs?/
const rowsLine = /Example Database: .*100,000 rows read on average per statement/
const durationLine = /Example Database: .*250 ms on average per statement/
const d1Messages = [
  'D1 DB is overloaded.',
  'D1 DB exceeded its CPU time limit and was reset.',
  "D1 DB's isolate exceeded its memory limit and was reset.",
  'Internal error while starting up D1 DB storage caused object to be reset.',
  'Internal error in D1 DB storage caused object to be reset.',
  'D1 DB storage operation exceeded timeout which caused object to be reset.',
]
const statusField = '$workers.event.response.status'

function invocation(status?: number, scriptName = worker.name, logType = 'cf-worker-event') {
  return { scriptName, logType, outcome: 'ok', attributes: { [statusField]: status } }
}

const noisyHttpLogs = [
  invocation(499),
  invocation(600),
  invocation(),
  invocation(500, 'unconfigured-worker'),
  // An application log can carry the same status, but is not an invocation.
  invocation(503, worker.name, 'cf-worker-log'),
]
const fiveResponses = [500, 503, 502, 504, 599].map((status) => invocation(status))

type QueryKind = 'http' | 'd1-errors' | 'rows' | 'duration'
type Params = Record<string, string | number>
type WorkerLog = {
  scriptName: string
  logType?: string
  outcome?: string
  attributes?: Record<string, number | undefined>
  message?: string
}
type Fixture = {
  logs?: WorkerLog[]
  rowsRead?: number
  durationMs?: number
  respond?: Partial<Record<QueryKind, () => Response>>
  slack?: Response
}

function assertPrivate(text: string) {
  for (const value of privateValues) assert.ok(!text.includes(value), 'private data was emitted')
}

function jsonRows(data: unknown[]) {
  return Response.json({ data, rows: data.length })
}

function workerAggregate(
  query: string,
  params: Params,
  logs: WorkerLog[],
  kind: 'http' | 'd1-errors',
) {
  // Model the empty success observed when Workers Logs SQL binds a numeric filter.
  if (Object.values(params).some((value) => typeof value === 'number')) return jsonRows([])
  assert.match(query, /^SELECT scriptName, COUNT\(\*\) AS count FROM logs\.workersLogs WHERE /i)
  assert.match(query, / GROUP BY scriptName$/i)
  const targetSlots = /scriptName IN \(([^)]+)\)/i.exec(query)?.[1]
  assert.ok(targetSlots)
  const workerNames = new Set(
    targetSlots.split(',').map((slot) => {
      const param = /^\$(\w+)$/.exec(slot.trim())?.[1]
      assert.ok(param, 'Worker names must be bound')
      return params[param]
    }),
  )
  assert.deepEqual(workerNames, new Set([worker.name]))
  const candidates = logs.filter((log) => workerNames.has(log.scriptName))
  let matching: WorkerLog[]
  if (kind === 'http') {
    assert.match(query, /AND logType = \$invocationType\b/i)
    const minStatus = Number(
      /AND attributes\['\$workers\.event\.response\.status'\] >= (\d+) /i.exec(query)?.[1],
    )
    const maxStatus = Number(
      /AND attributes\['\$workers\.event\.response\.status'\] <= (\d+) /i.exec(query)?.[1],
    )
    assert.doesNotMatch(query, /\boutcome\b/i)
    assert.equal(params.invocationType, 'cf-worker-event')
    assert.equal(minStatus, 500)
    assert.equal(maxStatus, 599)
    matching = candidates.filter((log) => {
      const status = log.attributes?.[statusField]
      return (
        log.logType === params.invocationType &&
        status !== undefined &&
        status >= minStatus &&
        status <= maxStatus
      )
    })
  } else {
    const terms = /AND \(([^)]+)\) GROUP BY scriptName$/i.exec(query)?.[1]
    assert.ok(terms, 'D1 log alternatives must be scoped to configured Workers')
    const patterns = terms.split(/ OR /i).map((term) => {
      const param = /^message LIKE \$(\w+)$/i.exec(term)?.[1]
      assert.ok(param, 'D1 log matching must query message with bound patterns')
      const pattern = params[param]
      assert.ok(typeof pattern === 'string')
      return pattern
    })
    assert.deepEqual(new Set(patterns), new Set(d1Messages.map((message) => `%${message}%`)))
    matching = candidates.filter(({ message }) =>
      patterns.some((pattern) => message?.includes(pattern.slice(1, -1))),
    )
  }
  return jsonRows(
    matching.length ? [{ scriptName: worker.name, count: String(matching.length) }] : [],
  )
}

async function slackPost(request: Request, start: string) {
  assert.equal(request.headers.get('authorization'), `Bearer ${env.SLACK_FLINT_BOT_TOKEN}`)
  const { channel, text } = (await request.json()) as { channel: string; text: string }
  assert.equal(channel, env.SLACK_CHANNEL_BUGS_ALERT)
  assert.match(text, /Production alerts/)
  assert.ok(text.includes(`${start} → ${end}`))
  assertPrivate(text)
  for (const rawMessage of d1Messages) assert.ok(!text.includes(rawMessage))
  return text
}

type SqlAnswer = { kind: QueryKind; answer: Response }

function d1Aggregate(sql: string, params: Params, fixture: Fixture): SqlAnswer {
  const reads = /\bAS avgRowsRead\b/i.test(sql)
  const alias = reads ? 'avgRowsRead' : 'avgDurationMs'
  const field = reads ? 'rowsRead' : 'queryDurationMs'
  assert.match(
    sql,
    new RegExp(`^SELECT AVG\\(${field}\\) AS ${alias} FROM events\\.d1Queries\\b`, 'i'),
  )
  assert.match(sql, /WHERE databaseId = \$databaseId AND error = '' GROUP BY query\b/i)
  assert.match(sql, new RegExp(`ORDER BY ${alias} DESC LIMIT 1$`, 'i'))
  assert.equal(params.databaseId, database.id)
  const value = reads ? fixture.rowsRead : fixture.durationMs
  return {
    kind: reads ? 'rows' : 'duration',
    answer: jsonRows(value === undefined ? [] : [{ [alias]: value }]),
  }
}

async function cloudflareAnswer(
  request: Request,
  start: string,
  fixture: Fixture,
): Promise<SqlAnswer> {
  assert.equal(request.url, 'https://api.cloudflare.com/client/v4/analytics/sql')
  assert.equal(request.headers.get('authorization'), `Bearer ${env.PRODUCTION_ALERTS_CF_TOKEN}`)
  const { query, params, scope, time_range } = (await request.json()) as {
    query: string
    params: Params
    scope: { accountTag: string }
    time_range: { start: string; end: string }
  }
  assert.deepEqual(scope, { accountTag: env.PRODUCTION_ALERTS_CF_ACCOUNT_ID })
  assert.deepEqual(time_range, { start, end })
  const sql = query.trim().replace(/\s+/g, ' ')
  if (!/\bFROM logs\.workersLogs\b/i.test(sql)) return d1Aggregate(sql, params, fixture)
  const kind = /\bmessage LIKE\b/i.test(sql) ? 'd1-errors' : 'http'
  return { kind, answer: workerAggregate(sql, params, fixture.logs ?? [], kind) }
}

function fakeProvider(fixture: Fixture, start = defaultStart) {
  const queries: QueryKind[] = []
  const posts: string[] = []
  const contractFailures: unknown[] = []
  const fetchFake: typeof fetch = Object.assign(
    async (...args: Parameters<typeof fetch>) => {
      let reply: () => Response
      try {
        const request = new Request(...args)
        assert.equal(request.method, 'POST')
        if (request.url === 'https://slack.com/api/chat.postMessage') {
          posts.push(await slackPost(request, start))
          reply = () => fixture.slack ?? Response.json({ ok: true })
        } else {
          const { kind, answer } = await cloudflareAnswer(request, start, fixture)
          queries.push(kind)
          reply = fixture.respond?.[kind] ?? (() => answer)
        }
      } catch (error) {
        // The runner sanitizes transport errors; fixture assertion failures must remain visible.
        contractFailures.push(error)
        throw error
      }
      return reply()
    },
    { preconnect: () => assert.fail('Unexpected preconnect') },
  )
  return { fetch: fetchFake, queries, posts, contractFailures }
}

type Thresholds = Partial<
  Record<'http5xx' | 'd1RowsRead' | 'd1DurationMs' | 'windowMinutes', number>
>

async function run(
  fixture: Fixture,
  options: { thresholds?: Thresholds; start?: string; dryRun?: boolean } = {},
) {
  const provider = fakeProvider(fixture, options.start)
  const config = JSON.stringify({ targets, thresholds: options.thresholds })
  const result = await runProductionAlerts(config, env, {
    now,
    fetch: provider.fetch,
    dryRun: options.dryRun ?? false,
  })
  if (provider.contractFailures.length) throw provider.contractFailures[0]
  assert.deepEqual(provider.queries.sort(), ['d1-errors', 'duration', 'http', 'rows'])
  assert.equal(result.checked, 2)
  assertPrivate(result.errors.join('\n'))
  return { result, posts: provider.posts }
}

let passed = 0
async function check(name: string, body: () => Promise<void>) {
  await body()
  passed += 1
  console.log(`PASS: ${name}`)
}

await check(
  'Four actual Worker 5xx responses are healthy despite unrelated and duplicate logs',
  async () => {
    const { result, posts } = await run({
      logs: [
        ...fiveResponses.slice(0, 4),
        ...noisyHttpLogs,
        { scriptName: worker.name, message: 'D1 binding not found' },
      ],
      rowsRead: 99_999,
      durationMs: 249,
    })
    assert.deepEqual(result, { checked: 2, signalCount: 0, posted: false, errors: [] })
    assert.deepEqual(posts, [])
  },
)

await check(
  'Five invocation status codes include 500 and 599 plus a normal 503 with outcome ok',
  async () => {
    const { result, posts } = await run({ logs: [...fiveResponses, ...noisyHttpLogs] })
    assert.deepEqual(result, { checked: 2, signalCount: 1, posted: true, errors: [] })
    assert.equal(posts.length, 1)
    assert.match(posts[0], httpLine)
  },
)

await check('A 2xx-only window stays healthy with an alert threshold of one', async () => {
  const { result, posts } = await run(
    { logs: [invocation(200), invocation(299)] },
    { thresholds: { http5xx: 1 } },
  )
  assert.deepEqual(result, { checked: 2, signalCount: 0, posted: false, errors: [] })
  assert.deepEqual(posts, [])
})

await check('Each documented D1 overload or reset emits an alert from one Worker log', async () => {
  for (const message of d1Messages) {
    const { result, posts } = await run({
      logs: [
        { scriptName: worker.name, message: `Error: D1_ERROR: ${message} ${rawText}` },
        { scriptName: 'unconfigured-worker', message },
      ],
    })
    assert.deepEqual(result, { checked: 2, signalCount: 1, posted: true, errors: [] })
    assert.equal(posts.length, 1)
    assert.match(posts[0], d1ErrorLine)
  }
})

await check(
  'Either independent D1 per-statement average meets its inclusive threshold',
  async () => {
    for (const [fixture, present, absent] of [
      [{ rowsRead: 100_000, durationMs: 249 }, rowsLine, durationLine],
      [{ rowsRead: 99_999, durationMs: 250 }, durationLine, rowsLine],
    ] as const) {
      const { result, posts } = await run(fixture)
      assert.deepEqual(result, { checked: 2, signalCount: 1, posted: true, errors: [] })
      assert.equal(posts.length, 1)
      assert.match(posts[0], present)
      assert.doesNotMatch(posts[0], absent)
    }
  },
)

await check('All confirmed signals are batched into one Slack post', async () => {
  const { result, posts } = await run({
    logs: [...fiveResponses, { scriptName: worker.name, message: d1Messages[0] }],
    rowsRead: 100_000,
    durationMs: 250,
  })
  assert.deepEqual(result, { checked: 2, signalCount: 4, posted: true, errors: [] })
  assert.equal(posts.length, 1)
  for (const line of [httpLine, d1ErrorLine, rowsLine, durationLine]) assert.match(posts[0], line)
})

await check('Overrides change all three thresholds and the delayed UTC window', async () => {
  const { result, posts } = await run(
    { logs: [invocation(500)], rowsRead: 75_000, durationMs: 125 },
    {
      thresholds: { http5xx: 1, d1RowsRead: 75_000, d1DurationMs: 125, windowMinutes: 45 },
      start: '2026-03-10T11:13:00.000Z',
    },
  )
  assert.deepEqual(result, { checked: 2, signalCount: 3, posted: true, errors: [] })
  assert.equal(posts.length, 1)
  assert.match(posts[0], /Example API: 1 HTTP 5xx responses?/)
  assert.match(posts[0], /Example Database: .*75,000 rows read on average per statement/)
  assert.match(posts[0], /Example Database: .*125 ms on average per statement/)
})

await check('Dry run detects breaches without calling Slack', async () => {
  const { result, posts } = await run({ logs: fiveResponses }, { dryRun: true })
  assert.deepEqual(result, { checked: 2, signalCount: 1, posted: false, errors: [] })
  assert.deepEqual(posts, [])
})

await check(
  'Workers and D1 provider failures do not mask independently confirmed signals',
  async () => {
    const failedLogs = () => Response.json({ data: [], rows: 0, errors: [providerDetails] })
    const throttled = () => new Response(providerDetails, { status: 429 })
    const unreachable = () => {
      throw new Error(providerDetails)
    }
    const { result, posts } = await run({
      rowsRead: 100_000,
      logs: [{ scriptName: worker.name, message: `D1_ERROR: ${d1Messages[0]} ${rawText}` }],
      respond: { http: failedLogs, duration: throttled },
    })
    assert.equal(result.posted, true)
    assert.equal(result.signalCount, 2)
    assert.equal(result.errors.length, 2)
    assert.ok(result.errors.some((error) => /Worker HTTP status.*invalid answer/i.test(error)))
    assert.ok(result.errors.some((error) => /D1.*HTTP 429/i.test(error)))
    assert.equal(posts.length, 1)
    assert.match(posts[0], rowsLine)
    assert.match(posts[0], d1ErrorLine)
    assert.doesNotMatch(posts[0], durationLine)

    const reversed = await run({
      logs: fiveResponses,
      durationMs: 250,
      respond: { 'd1-errors': unreachable, rows: throttled },
    })
    assert.equal(reversed.result.posted, true)
    assert.equal(reversed.result.signalCount, 2)
    assert.equal(reversed.result.errors.length, 2)
    assert.ok(reversed.result.errors.some((error) => /Worker D1 errors.*unreachable/i.test(error)))
    assert.ok(reversed.result.errors.some((error) => /D1.*HTTP 429/i.test(error)))
    assert.equal(reversed.posts.length, 1)
    assert.match(reversed.posts[0], httpLine)
    assert.match(reversed.posts[0], durationLine)
    assert.doesNotMatch(reversed.posts[0], rowsLine)
  },
)

await check('Duplicate aggregate groups cannot fabricate an HTTP alert', async () => {
  const { result, posts } = await run({
    respond: {
      http: () =>
        jsonRows([
          { scriptName: worker.name, count: '3' },
          { scriptName: worker.name, count: '3' },
        ]),
    },
  })
  assert.equal(result.signalCount, 0)
  assert.equal(result.posted, false)
  assert.deepEqual(posts, [])
  assert.equal(result.errors.length, 1)
  assert.match(result.errors[0], /Worker HTTP status.*invalid answer/i)
})

await check(
  'Slack ok:false and HTTP errors leave delivery unconfirmed without leaking provider text',
  async () => {
    for (const slack of [
      Response.json({ ok: false, error: providerDetails }),
      Response.json({ ok: true, error: providerDetails }, { status: 503 }),
    ]) {
      const { result, posts } = await run({ logs: fiveResponses, slack })
      assert.equal(result.signalCount, 1)
      assert.equal(result.posted, false)
      assert.equal(posts.length, 1)
      assert.match(posts[0], httpLine)
      assert.equal(result.errors.length, 1)
      assert.match(result.errors[0], /Slack.*delivery/i)
    }
  },
)

await check(
  'Missing, partial, or unsafe configuration rejects before any provider call',
  async () => {
    let calls = 0
    const neverFetch: typeof fetch = Object.assign(
      async () => {
        calls += 1
        return new Response(null, { status: 500 })
      },
      { preconnect: () => assert.fail('Unexpected preconnect') },
    )
    const options = { now, fetch: neverFetch, dryRun: false }
    async function refuse(
      config: string | undefined,
      givenEnv: Partial<typeof env>,
      reason: RegExp,
    ) {
      await assert.rejects(runProductionAlerts(config, givenEnv, options), (error: unknown) => {
        assert.ok(error instanceof Error)
        assert.match(error.message, reason)
        assertPrivate(error.message)
        return true
      })
      assert.equal(calls, 0)
    }
    await refuse(undefined, env, /Missing .*production-alerts\.json/)
    await refuse(rawText, env, /Invalid JSON/)
    await refuse(JSON.stringify({ targets: { workers: [worker] } }), env, /targets\.databases/)
    await refuse(JSON.stringify({ targets: { databases: [database] } }), env, /targets\.workers/)
    await refuse(
      JSON.stringify({ targets, thresholds: { windowMinutes: 0 } }),
      env,
      /windowMinutes/,
    )
    await refuse(
      JSON.stringify({ targets: { ...targets, workers: [{ ...worker, label: rawText }] } }),
      env,
      /target label/,
    )
    await refuse(
      JSON.stringify({ targets: { ...targets, workers: [{ ...worker, name: rawText }] } }),
      env,
      /target name/,
    )
    const config = JSON.stringify({ targets })
    for (const key of Object.keys(env) as (keyof typeof env)[]) {
      const missing = { ...env }
      Reflect.deleteProperty(missing, key)
      await refuse(config, missing, new RegExp(key))
    }
    await refuse(
      config,
      { ...env, PRODUCTION_ALERTS_CF_TOKEN: `header\r\n${rawText}` },
      /PRODUCTION_ALERTS_CF_TOKEN/,
    )
    await refuse(config, { ...env, SLACK_CHANNEL_BUGS_ALERT: rawText }, /SLACK_CHANNEL_BUGS_ALERT/)
  },
)

console.log(`${passed} production alert checks passed`)
