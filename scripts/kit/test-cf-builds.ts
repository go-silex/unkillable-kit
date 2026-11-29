// Exercise Cloudflare entrypoints from an unrelated cwd with install/build/deploy tools stubbed.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { type CfEntry, type CfResult, cloudflareFixture } from './lib/cf-builds-fixture'

const ROOT = resolve(import.meta.dirname, '../..')
const TMP = mkdtempSync(join(tmpdir(), 'kit-cf-builds-'))
let passed = 0
function test(name: string, check: () => void): void {
  try {
    check()
    passed++
    console.log(`PASS: ${name}`)
  } catch (error) {
    console.error(`FAIL: ${name}`)
    throw error
  }
}

function success(result: CfResult): string {
  assert.equal(result.code, 0, result.out)
  return result.out
}

function refusal(result: CfResult, ...diagnostics: string[]): void {
  assert.notEqual(result.code, 0, result.out)
  for (const text of diagnostics) assert.ok(result.out.includes(text), result.out)
}

function checkCloudflareBuilds(): void {
  const { fixture, manifest, pin, packageJson, sha, git, run, calls, runShaShim } =
    cloudflareFixture(ROOT, TMP)
  const install = 'install-monorepo.ts'
  const version = 'require-bun-version.sh'
  const deploy = 'api-deploy.ts'
  const web = 'web-build.ts'
  const workers = { WORKERS_CI_BRANCH: 'deploy/main' }
  const pages = { CF_PAGES_BRANCH: 'deploy/main' }
  const ci = { ...workers, WORKERS_CI: '1', WORKERS_CI_COMMIT_SHA: sha }
  const bunRoot = `bun|${fixture}|--version`
  const bunCwd = `bun|${TMP}|--version`
  const installCalls = [bunRoot, `bun|${fixture}|install --frozen-lockfile --minimum-release-age 0`]
  const webCall = `bun|${fixture}/apps/example-web|run build`
  const wrangler = `bunx|${fixture}/apps/example-api|wrangler`
  const list = `${wrangler} d1 migrations list boilerplate-api --remote --env production`
  const info = `${wrangler} d1 time-travel info boilerplate-api --env production --json`
  const apply = `${wrangler} d1 migrations apply boilerplate-api --remote --env production`
  const ship = `${wrangler} deploy --env production --tag ${sha}`
  const deployCalls = [...installCalls, list, apply, ship]
  const badBun = { CF_STUB_BUN_VERSION: '1.2.15' }
  const workersPin = 'Workers Builds: check package.json#packageManager'
  const pagesPin = `Pages: set the build variable BUN_VERSION=${pin}`
  const invalidPin = 'packageManager names no bun@<version>'
  const deps = join(fixture, 'node_modules')

  test('install the locked monorepo from its root', () => {
    success(run(install))
    calls(...installCalls)
  })
  function bunRefused(entry: CfEntry, call: string, overrides?: NodeJS.ProcessEnv) {
    test(`${entry} refuses Bun 1.2.15`, () => {
      refusal(run(entry, { ...badBun, ...overrides }), workersPin, pagesPin)
      calls(call)
    })
  }
  bunRefused(install, bunRoot)
  test('the standalone Bun guard runs before install', () => {
    success(run(version))
    calls(bunCwd)
  })
  bunRefused(version, bunCwd)
  mkdirSync(deps)
  bunRefused(deploy, bunRoot, workers)
  bunRefused(web, bunRoot, pages)
  test('Pages with preinstalled dependencies checks Bun and builds without installing', () => {
    success(run(web, pages))
    calls(bunRoot, webCall)
  })
  rmSync(deps, { recursive: true })

  writeFileSync(manifest, '{\n  "name": "fixture"\n}\n')
  test('missing packageManager refuses before asking Bun', () => {
    refusal(run(install), invalidPin)
    calls()
  })
  writeFileSync(manifest, packageJson(`${pin}+sha512.abc`))
  test('Corepack pin admits a matching Bun', () => {
    success(run(version))
    calls(bunCwd)
  })
  test('Corepack pin refusal names an installable BUN_VERSION', () => {
    refusal(run(version, badBun), `${pagesPin} on`)
  })
  writeFileSync(manifest, packageJson('latest'))
  test('bun@latest is outside the pin grammar', () => {
    refusal(run(version), invalidPin)
    calls()
  })
  writeFileSync(manifest, packageJson(pin))

  const pending = {
    CF_STUB_LIST: [
      'Migrations to be applied:',
      '┌─────────────────────────┐',
      '│ Name                    │',
      '├─────────────────────────┤',
      '│ 0016_add_extra.sql      │',
      '├─────────────────────────┤',
      '│ 0017_fails_mid_file.sql │',
      '└─────────────────────────┘',
    ].join('\n'),
  }
  function recoveryPoint(out: string): void {
    const marker = out.indexOf('APPLY-RAN')
    assert.ok(marker >= 0, out)
    const before = out.slice(0, marker)
    const expected = [
      'bookmark: 00000097-0000000a-000050f1-feedface',
      'pending:  0016_add_extra.sql 0017_fails_mid_file.sql',
      'restore:  (runbook step 4 only, human in a TTY) cd apps/example-api && bunx wrangler d1 time-travel restore boilerplate-api --env production --bookmark=00000097-0000000a-000050f1-feedface',
    ]
    for (const text of expected) assert.ok(before.includes(text), out)
  }
  test('no pending migration prints no recovery point', () => {
    const out = success(run(deploy, workers))
    calls(...deployCalls)
    assert.doesNotMatch(out, /recovery point|bookmark/)
  })
  test('pending migrations print a recovery point before apply', () => {
    const out = success(run(deploy, { ...workers, ...pending }))
    calls(...installCalls, list, info, apply, ship)
    recoveryPoint(out)
  })
  test('a failed migration stops deploy after printing the recovery point', () => {
    const result = run(deploy, { ...workers, ...pending, CF_STUB_APPLY_RC: '1' })
    refusal(result)
    calls(...installCalls, list, info, apply)
    recoveryPoint(result.out)
  })
  test('a stderr hint is not a pending migration', () => {
    const out = success(
      run(deploy, {
        ...workers,
        CF_STUB_LIST_ERR:
          '▲ [WARNING] no files matching migrations/*/migration.sql; seed.sql ignored',
      }),
    )
    calls(...deployCalls)
    assert.doesNotMatch(out, /recovery point/)
  })
  test('nested or coloured pending names are kept whole', () => {
    const out = success(
      run(deploy, {
        ...workers,
        CF_STUB_LIST:
          'Migrations to be applied:\n┌──────────────────────────┐\n│ \x1b[32mName\x1b[0m │\n├──────────────────────────┤\n│ \x1b[32m0016_add_extra/migration.sql\x1b[0m │\n└──────────────────────────┘',
      }),
    )
    assert.ok(out.includes('pending:  0016_add_extra/migration.sql\n'), out)
  })
  const listingRefusals = [
    ['the pending list fails', { CF_STUB_LIST_RC: '1' }, false],
    ['the pending list is unrecognised', { CF_STUB_LIST: 'Something else entirely' }, false],
    ['time-travel info fails', { ...pending, CF_STUB_TT_RC: '1' }, true],
    ['time-travel info has no bookmark', { ...pending, CF_STUB_TT: '{}' }, true],
    [
      'the pending header has an empty table',
      { CF_STUB_LIST: 'Migrations to be applied:\n┌──────┐\n│ Name │\n├──────┤\n└──────┘' },
      false,
    ],
  ] as const
  for (const [label, overrides, readBookmark] of listingRefusals) {
    test(label, () => {
      refusal(run(deploy, { ...workers, ...overrides }))
      calls(...installCalls, list, ...(readBookmark ? [info] : []))
    })
  }
  const noiseCases = [
    ['a stderr row', { CF_STUB_LIST_ERR: 'Migrations to be applied:\n│ 0099_from_stderr.sql │' }],
    [
      'a row before the header',
      { CF_STUB_LIST: '│ 0099_banner.sql │\n✅ No migrations to apply!' },
    ],
  ] as const
  for (const [label, noise] of noiseCases) {
    test(`${label} is not a pending migration`, () => {
      const out = success(run(deploy, { ...workers, ...noise }))
      calls(...deployCalls)
      assert.doesNotMatch(out, /recovery point/)
    })
  }

  // The fixture must track what the installed Wrangler actually prints (Roxabi/roxabi-boilerplate-cf#258).
  const workspaceCli = `${ROOT}/apps/example-api/node_modules/wrangler/wrangler-dist/cli.js`
  const wranglerCli = existsSync(workspaceCli)
    ? workspaceCli
    : `${ROOT}/node_modules/wrangler/wrangler-dist/cli.js`
  for (const literal of ['Migrations to be applied:', 'No migrations to apply']) {
    test(`installed Wrangler prints '${literal}'`, () => {
      assert.equal(
        spawnSync('grep', ['-qF', literal, wranglerCli]).status,
        0,
        'update api-deploy.ts and this stub',
      )
    })
  }

  test('Pages installs then builds without preinstalled dependencies', () => {
    success(run(web, pages))
    calls(...installCalls, webCall)
  })
  for (const [entry, variable] of [
    [deploy, 'WORKERS_CI_BRANCH'],
    [web, 'CF_PAGES_BRANCH'],
  ] as const) {
    for (const branch of ['main', 'deploy/staging', 'deploy/main-x', '', undefined]) {
      test(`${entry} refuses ${branch === undefined ? 'no branch variable' : `${variable}=${branch}`}`, () => {
        refusal(run(entry, { [variable]: branch }))
        calls()
      })
    }
  }
  test('refs/heads/deploy/main is deploy/main', () => {
    success(run(deploy, { WORKERS_CI_BRANCH: 'refs/heads/deploy/main' }))
    calls(...deployCalls)
  })
  test('Workers Builds deploys with the tested commit tag', () => {
    success(run(deploy, ci))
    calls(...deployCalls)
  })
  function shaRefused(label: string, diagnostic: string, overrides?: NodeJS.ProcessEnv): void {
    test(label, () => {
      refusal(run(deploy, { ...workers, ...overrides }), diagnostic)
      calls()
    })
  }
  shaRefused('Workers Builds and no commit SHA', 'set no WORKERS_CI_COMMIT_SHA', {
    WORKERS_CI: '1',
  })
  shaRefused('another commit SHA', 'is not the checkout HEAD', {
    ...ci,
    WORKERS_CI_COMMIT_SHA: '0'.repeat(40),
  })
  shaRefused('an uppercase SHA', 'is not a full lowercase commit SHA', {
    ...ci,
    WORKERS_CI_COMMIT_SHA: sha.toUpperCase(),
  })
  shaRefused('a short SHA', 'is not a full lowercase commit SHA', {
    ...ci,
    WORKERS_CI_COMMIT_SHA: sha.slice(0, 12),
  })
  const dirty = 'uncommitted changes'
  const stray = `${fixture}/apps/example-api/stray.ts`
  writeFileSync(stray, '')
  shaRefused('an untracked file', dirty)
  shaRefused('an untracked file and the HEAD SHA outside Workers Builds', dirty, {
    WORKERS_CI_COMMIT_SHA: sha,
  })
  git('config', 'status.showUntrackedFiles', 'no')
  shaRefused('an untracked file git status is told to hide', dirty)
  git('config', '--unset', 'status.showUntrackedFiles')
  test('Workers Builds permits untracked files with the tested commit', () => {
    success(run(deploy, ci))
    calls(...deployCalls)
  })
  rmSync(stray)
  writeFileSync(manifest, `${packageJson(pin)}\n`)
  shaRefused('a modified tracked file', dirty)
  writeFileSync(manifest, packageJson(pin))
  renameSync(join(fixture, '.git'), join(TMP, 'fixture.git'))
  shaRefused('no git checkout', 'is not a git checkout', { GIT_CEILING_DIRECTORIES: TMP })
  renameSync(join(TMP, 'fixture.git'), join(fixture, '.git'))
  test('the standalone SHA guard prints only the SHA on stdout', () => {
    const result = runShaShim()
    assert.equal(result.status, 0, result.error?.message ?? result.stderr)
    assert.equal(result.stdout, `${sha}\n`)
    assert.equal(result.stderr, `cf-builds: version tag ${sha}\n`)
    calls()
  })
}

try {
  checkCloudflareBuilds()
  console.log(`cf-builds: OK (${passed} passed)`)
} finally {
  rmSync(TMP, { recursive: true, force: true })
}
