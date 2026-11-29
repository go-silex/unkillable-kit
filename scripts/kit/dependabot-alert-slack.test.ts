import assert from 'node:assert/strict'

const mockPoll = `
const { alerts, encoding, clockMicros } = JSON.parse(process.argv[1])
const now = Date.parse('2026-12-01T00:05:00Z')
Object.defineProperty(globalThis, 'performance', {
  value: { timeOrigin: now, now: () => clockMicros / 1000 },
})
globalThis.fetch = async (url, init) => {
  if (String(url).startsWith('https://api.github.com/')) {
    if (!encoding) return Response.json(alerts)
    const bom = encoding === 'utf16le-bom' ? '\\ufeff' : ''
    return new Response(Buffer.from(bom + JSON.stringify(alerts), 'utf16le'))
  }
  if (url === 'https://slack.com/api/chat.postMessage') {
    console.log('mock Slack post ' + init.body)
    return Response.json({ ok: true })
  }
  throw new Error('Unexpected request')
}
// Load the CLI after installing the mock fetch and clock.
await import('./scripts/kit/dependabot-alert-slack.ts')
`

function poll(
  alerts: object[],
  options: { encoding?: 'utf16le' | 'utf16le-bom'; clockMicros?: number } = {},
) {
  const mock = 'mock'
  return Bun.spawnSync({
    cmd: [
      process.execPath,
      '--no-env-file',
      '--config=config/kit/bunfig.gates.toml',
      '-e',
      mockPoll,
      JSON.stringify({ alerts, encoding: options.encoding, clockMicros: options.clockMicros ?? 0 }),
    ],
    env: {
      CHANNEL: 'test-channel',
      EVENT_NAME: options.encoding ? 'workflow_dispatch' : 'schedule',
      GH_TOKEN: mock,
      LOOKBACK_MIN: '20',
      REPO: 'example/test',
      SLACK_BOT_TOKEN: mock,
    },
  })
}

let passed = 0
let failed = 0

function check(label: string, run: () => void) {
  try {
    run()
    passed++
    console.log(`PASS: ${label}`)
  } catch (error) {
    failed++
    console.error(`FAIL: ${label}`, error)
  }
}

for (const created of [
  '2026-11-31T00:00:00Z',
  '2026-11-30T24:00:00Z',
  '2027-02-29T00:00:00Z',
  '2026-13-01T00:00:00Z',
  '2026-12-01T00:60:00Z',
  '2026-12-01T00:00:60Z',
  '2026-12-01T00:00:00+24:00',
]) {
  check(`refuses invalid alert timestamp ${created} without posting`, () => {
    const result = poll([{ number: 1, created_at: created }])
    assert.equal(result.exitCode, 1)
    assert.doesNotMatch(result.stdout.toString(), /mock Slack post/)
    assert.match(result.stderr.toString(), /Invalid alert timestamp/)
  })
}

for (const created of ['2026-12-01T00:00:00.000123Z', '2026-11-30T19:00:00-05:00']) {
  check(`posts a recent alert at ${created}`, () => {
    const result = poll([{ number: 1, created_at: created }])
    assert.equal(result.exitCode, 0)
    assert.match(result.stdout.toString(), /mock Slack post/)
  })
}

for (const encoding of ['utf16le', 'utf16le-bom'] as const) {
  check(`manually posts the alert from a GitHub ${encoding} body`, () => {
    const result = poll(
      [
        {
          number: 7,
          severity: 'high',
          dependency: { package: { name: 'café' } },
          security_advisory: { ghsa_id: 'GHSA-test' },
          security_vulnerability: { first_patched_version: { identifier: '1.2.3' } },
        },
      ],
      { encoding },
    )
    assert.equal(result.exitCode, 0, result.stderr.toString())
    const marker = 'mock Slack post '
    const posts = result.stdout
      .toString()
      .split('\n')
      .filter((line) => line.startsWith(marker))
      .map((line) => JSON.parse(line.slice(marker.length)))
    assert.deepEqual(posts, [
      {
        channel: 'test-channel',
        text:
          ':shield: *1 Dependabot alert(s) open* on `example/test` (manual dispatch):\n' +
          '• `#7` *high* `café` · `GHSA-test` · fix `1.2.3` · <https://github.com/example/test/security/dependabot/7|open>', // qualified-refs:ignore
        unfurl_links: false,
        unfurl_media: false,
      },
    ])
  })
}

check('skips the alert 1 µs before cutoff and posts the one exactly at cutoff', () => {
  const result = poll(
    [
      { number: 21, created_at: '2026-11-30T23:45:00.000122Z' },
      { number: 22, created_at: '2026-11-30T23:45:00.000123Z' },
    ],
    { clockMicros: 123 },
  )
  assert.equal(result.exitCode, 0, result.stderr.toString())
  const stdout = result.stdout.toString()
  assert.doesNotMatch(stdout, /^mock Slack post .*\*#21\*/m) // qualified-refs:ignore
  assert.match(stdout, /^mock Slack post .*\*#22\*/m) // qualified-refs:ignore
  assert.match(stdout, /^done posted=1 open=2$/m)
})

console.log(`== Dependabot alert poll summary: ${passed} pass, ${failed} fail ==`)
if (failed > 0) process.exitCode = 1
