// Exercise Cloudflare entrypoints from an unrelated cwd with install/build/deploy tools stubbed.
import './lib/hermetic-git-preload'

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { type CfEntry, type CfResult, cloudflareFixture } from './lib/cf-builds-fixture'

const ROOT = resolve(import.meta.dirname, '../..')
const TMP = mkdtempSync(join(tmpdir(), 'kit-cf-builds-'))
let passed = 0
let failed = 0
function test(name: string, check: () => void): void {
  try {
    check()
    passed++
    console.log(`PASS: ${name}`)
  } catch (error) {
    failed++
    console.error(`FAIL: ${name}`, error)
  }
}

function success(result: CfResult): string {
  assert.equal(result.code, 0, result.stderr)
  return result.stdout + result.stderr
}

function refusal(result: CfResult, diagnostics: readonly string[], stdout = ''): void {
  assert.equal(result.code, 1, result.stderr)
  for (const text of diagnostics) assert.ok(result.stderr.includes(text), result.stderr)
  assert.equal(result.stdout, stdout)
}

function checkCloudflareBuilds(): void {
  const { fixture, manifest, pin, packageJson, sha, git, run, runProduct, calls } =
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
  const branchLog = "cf-builds: branch 'deploy/main'\n"
  const bunLog = `cf-builds: bun ${pin} (package.json#packageManager bun@${pin})\n`
  const badBunLog = bunLog.replace(`bun ${pin}`, 'bun 1.2.15')
  const deployLog = branchLog + bunLog

  test('install the locked monorepo from its root', () => {
    success(run(install))
    calls(...installCalls)
  })
  function bunRefused(entry: CfEntry, call: string, overrides?: NodeJS.ProcessEnv) {
    test(`${entry} refuses Bun 1.2.15`, () => {
      refusal(
        run(entry, { ...badBun, ...overrides }),
        [workersPin, pagesPin],
        (overrides ? branchLog : '') + badBunLog,
      )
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
    refusal(run(install), [invalidPin])
    calls()
  })
  writeFileSync(manifest, packageJson(`${pin}+sha512.abc`))
  test('Corepack pin admits a matching Bun', () => {
    success(run(version))
    calls(bunCwd)
  })
  test('Corepack pin refusal names an installable BUN_VERSION', () => {
    refusal(run(version, badBun), [`${pagesPin} on`], badBunLog)
  })
  writeFileSync(manifest, packageJson('latest'))
  test('bun@latest is outside the pin grammar', () => {
    refusal(run(version), [invalidPin])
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
    const result = run(deploy, { ...workers, ...pending })
    success(result)
    calls(...installCalls, list, info, apply, ship)
    recoveryPoint(result.stdout)
  })
  test('a failed migration stops deploy after printing the recovery point', () => {
    const result = run(deploy, { ...workers, ...pending, CF_STUB_APPLY_RC: '1' })
    assert.equal(result.code, 1, result.stderr)
    calls(...installCalls, list, info, apply)
    recoveryPoint(result.stdout)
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
  test('a late pending migration survives a large Wrangler listing', () => {
    const result = run(deploy, {
      ...workers,
      CF_STUB_LARGE_LIST: '1',
      CF_STUB_LIST: '│ 0017_fails_mid_file.sql │',
    })
    success(result)
    calls(...installCalls, list, info, apply, ship)
    recoveryPoint(result.stdout)
  })
  test('a successful Wrangler exit with a capture error refuses before apply', () => {
    refusal(
      run(deploy, { ...workers, CF_STUB_CAPTURE_ERROR: '1' }),
      ['cannot list pending D1 migrations'],
      deployLog,
    )
    calls(...installCalls, list)
  })
  const listingRefusals = [
    ['the pending list fails', { CF_STUB_LIST_RC: '1' }, false, 'cannot list pending'],
    [
      'the pending list is unrecognised',
      { CF_STUB_LIST: 'Something else entirely' },
      false,
      'not migrating blind',
    ],
    ['time-travel info fails', { ...pending, CF_STUB_TT_RC: '1' }, true, 'cannot read the D1'],
    ['time-travel info has no bookmark', { ...pending, CF_STUB_TT: '{}' }, true, 'no bookmark'],
    [
      'a bookmark split across lines is refused',
      { ...pending, CF_STUB_TT: '{"bookmark":\n"on-next-line"}' },
      true,
      'no bookmark',
    ],
    [
      'a bookmark separated by NBSP is refused',
      { ...pending, CF_STUB_TT: '{"bookmark":\u00a0"after-nbsp"}' },
      true,
      'no bookmark',
    ],
    [
      'a Unicode pending row requires a recovery point',
      {
        CF_STUB_LIST: 'Migrations to be applied:\n│ \ufeff │\nNo migrations to apply',
        CF_STUB_TT_RC: '1',
      },
      true,
      'cannot read the D1',
    ],
    [
      'the pending header has an empty table',
      { CF_STUB_LIST: 'Migrations to be applied:\n┌──────┐\n│ Name │\n├──────┤\n└──────┘' },
      false,
      'not migrating blind',
    ],
  ] as const
  for (const [label, overrides, readBookmark, diagnostic] of listingRefusals) {
    test(label, () => {
      refusal(run(deploy, { ...workers, ...overrides }), [diagnostic], deployLog)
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
        refusal(
          run(entry, { [variable]: branch }),
          ['error: refusing'],
          `cf-builds: branch '${branch || 'fixture'}'\n`,
        )
        calls()
      })
    }
    test(`${entry} refuses without HOME and BUN_INSTALL`, () => {
      refusal(run(entry, { [variable]: 'deploy/main', HOME: undefined, BUN_INSTALL: undefined }), [
        'HOME',
      ])
      calls()
    })
  }
  // Products copied the v0.16.0 showcase scripts and their `source` of the Kit guards (go-silex/unkillable-kit#341).
  const productDir = join(fixture, 'scripts/product')
  const product = 'scripts/product/deploy.sh'
  const productInstall = 'scripts/product/install.sh'
  const tagged = { WORKERS_CI: '1', WORKERS_CI_COMMIT_SHA: sha }
  const admitted = [
    ['deploy', 'WORKERS_CI_BRANCH', 'deploy/main'],
    ['build', 'CF_PAGES_BRANCH', 'refs/heads/deploy/main'],
  ] as const
  const refused = [
    ['deploy', 'main'],
    ['deploy', 'deploy/staging'],
    ['build', ''],
    ['deploy', undefined],
  ] as const
  mkdirSync(productDir)
  function sourcedDeploy(errexit: string): void {
    writeFileSync(
      join(fixture, product),
      `#!/usr/bin/env bash
${errexit}
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
source "$ROOT/scripts/kit/cf-builds/require-deploy-branch.sh"
require_deploy_branch "$ROOT" "$1"
source "$ROOT/scripts/kit/cf-builds/require-deploy-sha.sh"
DEPLOY_SHA="$(require_deploy_sha "$ROOT")"
source "$ROOT/scripts/kit/cf-builds/require-bun-version.sh"
require_bun_version "$ROOT"
echo "product: $1 $DEPLOY_SHA"
`,
    )
    for (const [verb, variable, branch] of admitted) {
      test(`${errexit}: sourced guards let ${verb} run on ${variable}=${branch}`, () => {
        const result = runProduct(product, [verb], { ...tagged, [variable]: branch })
        assert.equal(result.code, 0, result.stderr)
        assert.equal(
          result.stdout,
          `cf-builds: branch '${branch}'\n${bunLog}product: ${verb} ${sha}\n`,
        )
        assert.equal(result.stderr, `cf-builds: version tag ${sha}\n`)
        calls(bunCwd)
      })
    }
    for (const [verb, branch] of refused) {
      const shown = branch || 'fixture'
      test(`${errexit}: a sourced branch guard stops ${verb} on '${shown}'`, () => {
        refusal(
          runProduct(product, [verb], { WORKERS_CI_BRANCH: branch }),
          [
            `error: refusing ${verb} — branch is '${shown}', only deploy/main (CI-gated) is allowed.
  Break-glass: docs/kit/deploy-cloudflare.md § Break-glass.\n`,
          ],
          `cf-builds: branch '${shown}'\n`,
        )
        calls()
      })
    }
    test(`${errexit}: a sourced Bun guard stops the deploy script`, () => {
      refusal(
        runProduct(product, ['deploy'], { ...ci, ...badBun }),
        [workersPin, pagesPin],
        branchLog + badBunLog,
      )
      calls(bunCwd)
    })
  }
  sourcedDeploy('set -uo pipefail')
  sourcedDeploy('set -euo pipefail')
  // As in v0.16.0, a refusal inside `$(…)` stops the script only under set -e.
  test('a sourced SHA guard stops the deploy script under set -e', () => {
    refusal(
      runProduct(product, ['deploy'], { ...workers, WORKERS_CI: '1' }),
      ['set no WORKERS_CI_COMMIT_SHA'],
      branchLog,
    )
    calls()
  })
  // The v0.16.0 functions also read variables the Product script sets readonly, without exporting them.
  const productLocal = 'scripts/product/local.sh'
  writeFileSync(
    join(fixture, productLocal),
    `#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
readonly WORKERS_CI_BRANCH=deploy/main
readonly WORKERS_CI=1
readonly WORKERS_CI_COMMIT_SHA=$1
source "$ROOT/scripts/kit/cf-builds/require-deploy-branch.sh"
require_deploy_branch "$ROOT" deploy
source "$ROOT/scripts/kit/cf-builds/require-deploy-sha.sh"
DEPLOY_SHA="$(require_deploy_sha "$ROOT")"
echo "product: deploy $DEPLOY_SHA"
`,
  )
  test('sourced guards read readonly, unexported Product script variables', () => {
    const result = runProduct(productLocal, [sha])
    assert.equal(result.code, 0, result.stderr)
    assert.equal(result.stdout, `${branchLog}product: deploy ${sha}\n`)
    calls()
  })
  test('a readonly, unexported Workers Builds flag without a SHA still refuses', () => {
    refusal(runProduct(productLocal, ['']), ['set no WORKERS_CI_COMMIT_SHA'], branchLog)
    calls()
  })
  writeFileSync(
    join(fixture, productInstall),
    `#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
source scripts/kit/cf-builds/require-bun-version.sh
if ! command -v bun >/dev/null 2>&1; then
  want="$(package_bun_version "$ROOT")"
  echo "product: install bun-v$want"
  export PATH="$BUN_INSTALL/bin:$PATH"
fi
require_bun_version "$ROOT"
bun install --frozen-lockfile
`,
  )
  const productBunInstall = `bun|${fixture}|install --frozen-lockfile`
  const noBun = join(TMP, 'no-bun')
  mkdirSync(noBun)
  for (const tool of ['bash', 'dirname', 'sed']) {
    const path = Bun.which(tool, { PATH: '/usr/bin:/bin' })
    assert.ok(path, `${tool} not found`)
    symlinkSync(path, join(noBun, tool))
  }
  test('a sourced Bun guard admits the pinned Bun before a Product install', () => {
    success(runProduct(productInstall, []))
    calls(bunRoot, productBunInstall)
  })
  test('a sourced Bun guard stops a Product install on another Bun', () => {
    refusal(runProduct(productInstall, [], badBun), [workersPin, pagesPin], badBunLog)
    calls(bunRoot)
  })
  test('a Product install without Bun reads the pin from the sourced guard', () => {
    const result = runProduct(productInstall, [], { PATH: noBun })
    assert.equal(result.code, 0, result.stderr)
    assert.equal(result.stdout, `product: install bun-v${pin}\n${bunLog}`)
    calls(bunRoot, productBunInstall)
  })
  writeFileSync(manifest, packageJson('latest'))
  test('a Product install without Bun stops on a pin outside the grammar', () => {
    refusal(runProduct(productInstall, [], { PATH: noBun }), [invalidPin])
    calls()
  })
  writeFileSync(manifest, packageJson(pin))
  rmSync(productDir, { recursive: true })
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
      refusal(run(deploy, { ...workers, ...overrides }), [diagnostic], branchLog)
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
  writeFileSync(
    join(TMP, '.env'),
    `WORKERS_CI=1\nWORKERS_CI_COMMIT_SHA=${sha}\nWORKERS_CI_BRANCH=deploy/main\n`,
  )
  for (const entry of ['require-deploy-sha.sh', 'require-deploy-sha.ts', deploy, web] as const) {
    test(`${entry} refuses on a runtime that loads dotenv`, () => {
      refusal(run(entry, { CF_STUB_OLD_RUNTIME: '1' }), ['Bun 1.3.3 or later'])
      calls()
    })
  }
  writeFileSync(manifest, packageJson(pin))
  renameSync(join(fixture, '.git'), join(TMP, 'fixture.git'))
  shaRefused('no git checkout', 'is not a git checkout', { GIT_CEILING_DIRECTORIES: TMP })
  renameSync(join(TMP, 'fixture.git'), join(fixture, '.git'))
  test('the standalone SHA guard prints only the SHA on stdout', () => {
    const result = run('require-deploy-sha.sh')
    assert.equal(result.code, 0, result.stderr)
    assert.equal(result.stdout, `${sha}\n`)
    assert.equal(result.stderr, `cf-builds: version tag ${sha}\n`)
    calls()
  })
}

try {
  checkCloudflareBuilds()
  if (failed) {
    console.error(`cf-builds: FAILED (${passed} passed, ${failed} failed)`)
    process.exitCode = 1
  } else {
    console.log(`cf-builds: OK (${passed} passed)`)
  }
} finally {
  rmSync(TMP, { recursive: true, force: true })
}
