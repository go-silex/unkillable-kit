import assert from 'node:assert/strict'

const mockPoll = `
const created = process.argv[1]
const now = Date.parse('2026-12-01T00:05:00Z')
Object.defineProperty(globalThis, 'performance', { value: { timeOrigin: now, now: () => 0 } })
globalThis.fetch = async (url) => {
  if (String(url).startsWith('https://api.github.com/')) {
    return Response.json([{ number: 1, created_at: created }])
  }
  if (url === 'https://slack.com/api/chat.postMessage') {
    console.log('mock Slack post')
    return Response.json({ ok: true })
  }
  throw new Error('Unexpected request')
}
// Load the CLI after installing the mock fetch and clock.
await import('./scripts/kit/dependabot-alert-slack.ts')
`

function poll(created: string) {
  const mock = 'mock'
  return Bun.spawnSync({
    cmd: [
      process.execPath,
      '--no-env-file',
      '--config=config/kit/bunfig.gates.toml',
      '-e',
      mockPoll,
      created,
    ],
    env: {
      CHANNEL: 'test-channel',
      EVENT_NAME: 'schedule',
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
    const result = poll(created)
    assert.equal(result.exitCode, 1)
    assert.doesNotMatch(result.stdout.toString(), /mock Slack post/)
    assert.match(result.stderr.toString(), /Invalid alert timestamp/)
  })
}

for (const created of ['2026-12-01T00:00:00.000123Z', '2026-11-30T19:00:00-05:00']) {
  check(`posts a recent alert at ${created}`, () => {
    const result = poll(created)
    assert.equal(result.exitCode, 0)
    assert.match(result.stdout.toString(), /mock Slack post/)
  })
}

console.log(`== Dependabot alert poll summary: ${passed} pass, ${failed} fail ==`)
if (failed > 0) process.exitCode = 1
