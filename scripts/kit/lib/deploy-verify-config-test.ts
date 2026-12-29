import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type Step as WorkflowStep, workflowValue } from './workflow-expressions'

export type Run = {
  code: number
  stdout: string
  stderr: string
  outputs: string
  alert: string | null
  calls: string
}
export type HealthAnswer = { status?: number; body?: unknown; exit?: number }
type Check = (name: string, body: () => void | Promise<void>) => Promise<void>
type RunCli = (config: unknown, env?: Record<string, string>) => Run
type Step = Pick<WorkflowStep, 'id' | 'if' | 'uses' | 'run' | 'env'>
const rootTree = '1'.repeat(40)
const configTree = '2'.repeat(40)
const productTree = '3'.repeat(40)
const blob = '4'.repeat(40)
const tree = (sha: string, entries: unknown[], truncated = false) =>
  JSON.stringify({ sha, tree: entries, truncated })
const entry = (path: string, sha: string, type: string, mode: string, size?: number) => ({
  path,
  sha,
  type,
  mode,
  size,
})

// The actual workflow command runs against this fake Git object API, with no network access.
const fakeGh = `#!/usr/bin/env bash
printf '%s\\n' "$*" >>"$STUB_LOG"
[[ "$2" != "\${STUB_FAIL:-}" ]] || exit 1
case "$2" in
  */commits/*) printf '%s' "$STUB_COMMIT" ;;
  */trees/1111111111111111111111111111111111111111) printf '%s' "$STUB_ROOT" ;; */trees/2222222222222222222222222222222222222222) printf '%s' "$STUB_CONFIG" ;; */trees/3333333333333333333333333333333333333333) printf '%s' "$STUB_PRODUCT" ;;
  */blobs/4444444444444444444444444444444444444444)
    [[ "$*" == *'Accept: application/vnd.github.raw+json'* ]] || exit 1; cat "$STUB_BYTES" ;;
  *) exit 1 ;;
esac
`

function guard(expression: string, configured: string): boolean {
  return workflowValue(expression, { steps: { cfg: { outputs: { configured } } } }) === 'true'
}

export async function verifyConfigCliCases(
  root: string,
  check: Check,
  runCli: RunCli,
  health: (url: string, answer: HealthAnswer) => void,
  { SHA, NEXT, API, WEB }: { SHA: string; NEXT: string; API: string; WEB: string },
): Promise<void> {
  const workflow = Bun.YAML.parse(
    readFileSync(join(root, '.github/workflows/deploy-verify-branch.yml'), 'utf8'),
  ) as {
    jobs: { verify: { steps: Step[] } }
  }
  const steps = workflow.jobs.verify.steps
  const cfg = steps.find((step) => step.id === 'cfg')!
  const setup = steps.find((step) => step.uses?.startsWith('oven-sh/setup-bun@'))!
  const verify = steps.find((step) => step.id === 'verify')!
  const checkout = steps.findIndex((step) => step.uses?.startsWith('actions/checkout@'))
  const temp = mkdtempSync(join(tmpdir(), 'deploy-config-preflight-'))
  const prefix = 'repos/example/product/git'
  const file = join(temp, 'deploy-verify.json')
  const output = join(temp, 'output')
  const log = join(temp, 'calls')
  const bytes = join(temp, 'bytes')
  writeFileSync(join(temp, 'gh'), fakeGh, { mode: 0o755 })

  function preflight(
    content: Buffer | string,
    deploySha: string,
    branch: string,
    overrides: Record<string, string> = {},
  ) {
    const body = Buffer.isBuffer(content) ? content : Buffer.from(content)
    writeFileSync(bytes, body)
    writeFileSync(output, '')
    writeFileSync(log, '')
    rmSync(file, { force: true })
    const r = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', cfg.run!], {
      cwd: root,
      encoding: 'utf8',
      env: {
        PATH: `${temp}:/usr/bin:/bin`,
        HOME: temp,
        GH_TOKEN: 'fixture',
        GITHUB_REPOSITORY: 'example/product',
        GITHUB_OUTPUT: output,
        DEPLOY_CONFIG_FILE: file,
        SOURCE_BRANCH: branch,
        DEPLOY_SHA: deploySha,
        STUB_LOG: log,
        STUB_BYTES: bytes,
        STUB_COMMIT: JSON.stringify({ sha: deploySha, tree: { sha: rootTree } }),
        STUB_ROOT: tree(rootTree, [entry('config', configTree, 'tree', '040000')]),
        STUB_CONFIG: tree(configTree, [entry('product', productTree, 'tree', '040000')]),
        STUB_PRODUCT: tree(productTree, [
          entry('deploy-verify.json', blob, 'blob', '100644', body.length),
        ]),
        ...overrides,
      },
    })
    const outputs = readFileSync(output, 'utf8')
    const configured = outputs === 'configured=true\n' ? 'true' : ''
    return {
      ...r,
      outputs,
      calls: readFileSync(log, 'utf8'),
      data: configured ? readFileSync(file) : null,
      setup: guard(setup.if!, configured),
      verify: guard(verify.if!, configured),
    }
  }

  try {
    await check(
      'workflow: config preflight is between trusted checkout and Bun, with one shared file',
      () => {
        assert.ok(
          checkout >= 0 &&
            checkout < steps.indexOf(cfg) &&
            steps.indexOf(cfg) < steps.indexOf(setup),
        )
        assert.ok(steps.indexOf(setup) < steps.indexOf(verify))
        assert.equal(cfg.env?.DEPLOY_CONFIG_FILE, `\${{ runner.temp }}/deploy-verify.json`)
        assert.equal(verify.env?.DEPLOY_CONFIG_FILE, cfg.env?.DEPLOY_CONFIG_FILE)
        assert.equal(cfg.env?.DEPLOY_SHA, `\${{ steps.deploy.outputs.sha }}`)
        assert.equal(verify.env?.DEPLOY_SHA, cfg.env?.DEPLOY_SHA)
      },
    )

    await check('preflight: only absence in a complete tree skips Bun and verification', () => {
      for (const branch of ['main', 'staging']) {
        for (const [key, sha] of [
          ['STUB_ROOT', rootTree],
          ['STUB_CONFIG', configTree],
          ['STUB_PRODUCT', productTree],
        ] as const) {
          const r = preflight('{}', SHA, branch, { [key]: tree(sha, []) })
          assert.deepEqual([r.status, r.outputs, r.setup, r.verify], [0, '', false, false])
          const notice = `::notice title=Deploy verify: no config::deploy/${branch} `
          assert.ok(r.stdout.startsWith(notice), r.stdout)
          assert.doesNotMatch(r.calls, /blobs\//)
        }
      }
    })

    await check(
      'preflight: object lookup failures and malformed or wrong-type objects stop before Bun',
      () => {
        const failures: Record<string, string>[] = [
          ...[
            `commits/${SHA}`,
            `trees/${rootTree}`,
            `trees/${configTree}`,
            `trees/${productTree}`,
            `blobs/${blob}`,
          ].map((path) => ({ STUB_FAIL: `${prefix}/${path}` })),
          { STUB_COMMIT: '{}' },
          { STUB_COMMIT: 'not json' },
          { STUB_COMMIT: JSON.stringify({ sha: NEXT, tree: { sha: rootTree } }) },
          { STUB_ROOT: tree(rootTree, [], true) },
          { STUB_ROOT: tree(rootTree, [{}]) },
          { STUB_ROOT: `${tree(rootTree, [])}{}` },
          { STUB_ROOT: tree(rootTree, [entry('config', configTree, 'blob', '120000')]) },
          {
            STUB_ROOT: tree(rootTree, [
              entry('config', configTree, 'tree', '040000'),
              entry('config', configTree, 'tree', '040000'),
            ]),
          },
          { STUB_CONFIG: '{}' },
          { STUB_CONFIG: tree(configTree, [entry('product', productTree, 'blob', '100644')]) },
          {
            STUB_PRODUCT: tree(productTree, [
              entry('deploy-verify.json', blob, 'blob', '120000', 2),
            ]),
          },
          {
            STUB_PRODUCT: tree(productTree, [entry('deploy-verify.json', blob, 'tree', '040000')]),
          },
          {
            STUB_PRODUCT: tree(productTree, [
              entry('deploy-verify.json', blob, 'blob', '100644', 65537),
            ]),
          },
          {
            STUB_PRODUCT: tree(productTree, [
              entry('deploy-verify.json', blob, 'blob', '100644', 1),
            ]),
          },
        ]
        for (const branch of ['main', 'staging']) {
          for (const overrides of failures) {
            const r = preflight('{}', SHA, branch, overrides)
            assert.equal(r.status, 1, JSON.stringify(overrides))
            assert.match(r.stderr, /::error.*not readable/)
            assert.deepEqual([r.outputs, r.setup, r.verify], ['', false, false])
          }
        }
        const tooLong = preflight(Buffer.alloc(65537), SHA, 'main')
        assert.notEqual(tooLong.status, 0)
        assert.doesNotMatch(tooLong.calls, /blobs\//)
        const bounded = preflight(Buffer.alloc(65537), SHA, 'main', {
          STUB_PRODUCT: tree(productTree, [
            entry('deploy-verify.json', blob, 'blob', '100644', 65536),
          ]),
        })
        assert.notEqual(bounded.status, 0)
        assert.equal(bounded.outputs, '')
        const max = preflight(Buffer.alloc(65536), SHA, 'main')
        assert.equal(max.status, 0, max.stderr)
        assert.equal(max.data?.length, 65536)
      },
    )

    await check(
      'preflight bytes feed the CLI at deploy SHA for both branches and pin modes',
      () => {
        const cases = {
          main: { deploySha: SHA, url: API, other: WEB, timeout: 7 },
          staging: { deploySha: 'b'.repeat(40), url: WEB, other: API, timeout: undefined },
        }
        for (const [branch, { deploySha, url, other, timeout }] of Object.entries(cases)) {
          const content = JSON.stringify({ timeoutMinutes: timeout, targets: { [branch]: [url] } })
          const modes = [
            { expected: deploySha, pin: '', target: `deploy/${branch}`, origin: 'promotion at ' },
            { expected: NEXT, pin: NEXT, target: 'pinned', origin: 'now — until ' },
          ]
          for (const { expected, pin, target, origin } of modes) {
            health(url, { body: { versionTag: expected } })
            const r = preflight(content, deploySha, branch)
            assert.equal(r.status, 0, r.stderr)
            assert.deepEqual([r.outputs, r.setup, r.verify], ['configured=true\n', true, true])
            assert.deepEqual(r.data, Buffer.from(content))
            const calls = r.calls.trimEnd().split('\n')
            assert.deepEqual([calls[0], calls.length], [`api ${prefix}/commits/${deploySha}`, 5])
            assert.ok(!calls.includes(`api ${prefix}/commits/${NEXT}`))
            const cli = runCli(r.data!, {
              SOURCE_BRANCH: branch,
              DEPLOY_SHA: deploySha,
              EXPECTED_SHA: pin,
              STUB_LOCAL_CONFIG: JSON.stringify({
                timeoutMinutes: timeout === undefined ? 7 : undefined,
                targets: { [branch]: [other] },
              }),
            })
            assert.equal(cli.code, 0, cli.stderr)
            assert.equal(cli.outputs, 'verdict=served\nalert=false\n')
            const timing = `deploy-verify: expecting ${expected} (${target}) on 1 target(s), ${timeout ?? 20} min from ${origin}`
            assert.ok(cli.stdout.startsWith(timing) || cli.stdout.includes(`\n${timing}`))
            assert.ok(cli.calls.includes(`--url ${url}\n`))
            assert.ok(!cli.calls.includes(`--url ${other}\n`))
            assert.doesNotMatch(cli.calls, /git\/(commits|trees|blobs)\//)
          }
        }
      },
    )

    await check(
      'CLI: real preflight invalid UTF-8 and JSON bytes are refused without effects',
      () => {
        for (const content of [Buffer.from([0xff]), Buffer.from('{')]) {
          const r = preflight(content, SHA, 'main')
          assert.equal(r.status, 0, r.stderr)
          const cli = runCli(r.data!)
          assert.equal(cli.code, 1)
          assert.match(cli.stderr, /REFUSED/)
          assert.equal(cli.outputs, '')
          assert.equal(cli.alert, null)
          assert.doesNotMatch(cli.calls, /curl |actions\/|activity\?/)
        }
      },
    )
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}
