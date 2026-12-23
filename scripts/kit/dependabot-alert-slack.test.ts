import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const mockPoll = `
const { alerts, encoding } = JSON.parse(process.argv[1])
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
// Load the CLI after installing the mock fetch.
await import('./scripts/kit/dependabot-alert-slack.ts')
`

function poll(
  event: 'schedule' | 'workflow_dispatch',
  alerts: object[],
  options: { encoding?: 'utf16le' | 'utf16le-bom'; slackToken?: string } = {},
) {
  const mock = 'mock'
  return Bun.spawnSync({
    cmd: [
      process.execPath,
      '--no-env-file',
      '--config=config/kit/bunfig.gates.toml',
      '-e',
      mockPoll,
      JSON.stringify({ alerts, encoding: options.encoding }),
    ],
    env: {
      CHANNEL: 'test-channel',
      EVENT_NAME: event,
      GH_TOKEN: mock,
      REPO: 'example/test',
      SLACK_BOT_TOKEN: options.slackToken ?? mock,
    },
  })
}

function slackPosts(result: { stdout: Buffer }): { channel: string; text: string }[] {
  const marker = 'mock Slack post '
  return result.stdout
    .toString()
    .split('\n')
    .filter((line) => line.startsWith(marker))
    .map((line) => JSON.parse(line.slice(marker.length)))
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

// An App without the alerts permission fails its token mint, which would stop the job
// before the script can skip or post.
check('the poll reads alerts with the workflow token, not an App token', () => {
  const workflow = Bun.YAML.parse(
    readFileSync('.github/workflows/dependabot-alert-slack.yml', 'utf8'),
  ) as {
    jobs: Record<
      string,
      {
        permissions: Record<string, string>
        steps: { uses?: string; env?: Record<string, string> }[]
      }
    >
  }
  const { permissions, steps } = workflow.jobs['notify-alerts']
  assert.equal(permissions['vulnerability-alerts'], 'read')
  assert.ok(!steps.some((step) => step.uses?.startsWith('actions/create-github-app-token@')))
  const token = steps.find((step) => step.env?.GH_TOKEN)?.env?.GH_TOKEN ?? ''
  assert.match(token, /^\$\{\{ github\.token \}\}$/)
})

check('the daily check lists every open alert in one post, whatever its age', () => {
  const result = poll('schedule', [
    { number: 21, created_at: '2025-01-01T00:00:00Z' },
    { number: 22, created_at: '2026-12-01T00:00:00Z' },
  ])
  assert.equal(result.exitCode, 0, result.stderr.toString())
  const posts = slackPosts(result)
  assert.equal(posts.length, 1)
  assert.match(posts[0].text, /^:shield: \*2 Dependabot .* \(daily check\):\n.*#21.*\n.*#22.*$/) // qualified-refs:ignore
})

check('the daily check posts nothing without an open alert', () => {
  const result = poll('schedule', [])
  assert.equal(result.exitCode, 0, result.stderr.toString())
  assert.deepEqual(slackPosts(result), [])
})

check('a manual dispatch confirms Slack delivery without an open alert', () => {
  const result = poll('workflow_dispatch', [])
  assert.equal(result.exitCode, 0, result.stderr.toString())
  assert.match(slackPosts(result)[0]?.text ?? '', /0 open alerts/)
})

check('the daily check skips with a notice without a Slack token', () => {
  const result = poll('schedule', [{ number: 1 }], { slackToken: '' })
  assert.equal(result.exitCode, 0, result.stderr.toString())
  assert.match(result.stdout.toString(), /^::notice::SLACK_FLINT_BOT_TOKEN unset/m)
  assert.deepEqual(slackPosts(result), [])
})

check('a manual dispatch fails without a Slack token', () => {
  const result = poll('workflow_dispatch', [{ number: 1 }], { slackToken: '' })
  assert.equal(result.exitCode, 1)
  assert.match(result.stderr.toString(), /Missing secret SLACK_FLINT_BOT_TOKEN/)
  assert.deepEqual(slackPosts(result), [])
})

for (const encoding of ['utf16le', 'utf16le-bom'] as const) {
  check(`manually posts the alert from a GitHub ${encoding} body`, () => {
    const result = poll(
      'workflow_dispatch',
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
    assert.deepEqual(slackPosts(result), [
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

console.log(`== Dependabot alert poll summary: ${passed} pass, ${failed} fail ==`)
if (failed > 0) process.exitCode = 1
