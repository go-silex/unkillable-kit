import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { hermeticGitEnv } from './hermetic-git'

export type CfEntry =
  | 'install-monorepo.ts'
  | 'api-deploy.ts'
  | 'web-build.ts'
  | 'require-bun-version.ts'
  | 'require-bun-version.sh'
  | 'require-deploy-branch.ts'
  | 'require-deploy-sha.ts'
export type CfResult = { code: number; stdout: string; stderr: string }

export function cloudflareFixture(ROOT: string, TMP: string) {
  const fixture = join(TMP, 'repo')
  const bin = join(TMP, 'bin')
  const log = join(TMP, 'calls.log')
  const scripts = join(fixture, 'scripts/kit/cf-builds')
  const config = 'config/kit/bunfig.gates.toml'
  const manifest = join(fixture, 'package.json')
  const pin = '9.8.7'
  const packageJson = (spec: string) =>
    `{\n  "name": "fixture",\n  "packageManager": "bun@${spec}"\n}\n`
  const env = hermeticGitEnv({
    PATH: `${bin}:/usr/bin:/bin`,
    HOME: TMP,
    BUN_INSTALL: TMP,
    CF_BUILDS_TEST_LOG: log,
    CF_BUILDS_REAL_BUN: process.execPath,
    KIT_SHOWCASE_DEPLOY: '1',
  })

  function git(...args: string[]): string {
    const result = spawnSync('git', ['-C', fixture, ...args], { env, encoding: 'utf8' })
    assert.equal(result.status, 0, result.error?.message ?? result.stderr)
    return result.stdout.trim()
  }

  for (const dir of [
    bin,
    `${fixture}/config/kit`,
    `${fixture}/apps/example-api`,
    `${fixture}/apps/example-web`,
  ]) {
    mkdirSync(dir, { recursive: true })
  }
  cpSync(`${ROOT}/scripts/kit/cf-builds`, scripts, { recursive: true })
  cpSync(`${ROOT}/config/kit/bunfig.gates.toml`, join(fixture, config))
  writeFileSync(manifest, packageJson(pin))
  // Launch from a different checkout context with conflicting .env and bunfig defaults.
  writeFileSync(join(TMP, 'package.json'), packageJson('0.0.0'))
  writeFileSync(join(TMP, '.env'), 'WORKERS_CI=1\nWORKERS_CI_BRANCH=main\n')
  writeFileSync(join(TMP, 'bunfig.toml'), 'preload = ["./unexpected-preload.ts"]\n')
  writeFileSync(join(TMP, 'unexpected-preload.ts'), 'throw new Error("unexpected cwd preload")\n')
  git('init', '-q', '-b', 'fixture')
  git('config', 'maintenance.auto', 'false')
  git('config', 'gc.auto', '0')
  git('add', '-A')
  git(
    '-c',
    'user.email=kit@example.com',
    '-c',
    'user.name=kit',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-qm',
    'fixture',
  )

  writeFileSync(
    join(bin, 'bun'),
    `#!/bin/sh
[ "$1" != --no-env-file ] || exec "$CF_BUILDS_REAL_BUN" "$@"
printf 'bun|%s|%s\\n' "$PWD" "$*" >>"$CF_BUILDS_TEST_LOG"
[ "$*" != --version ] || printf '%s\\n' "\${CF_STUB_BUN_VERSION:-${pin}}"
`,
    { mode: 0o755 },
  )
  // Wrangler listing and bookmark text from the remote rehearsal (Roxabi/roxabi-boilerplate-cf#258).
  writeFileSync(
    join(bin, 'bunx'),
    `#!/bin/sh
printf 'bunx|%s|%s\\n' "$PWD" "$*" >>"$CF_BUILDS_TEST_LOG"
case "$*" in
  *"d1 migrations list"*)
    [ -z "$CF_STUB_LIST_RC" ] || exit "$CF_STUB_LIST_RC"
    [ -z "$CF_STUB_LIST_ERR" ] || printf '%s\\n' "$CF_STUB_LIST_ERR" >&2
    if [ -n "$CF_STUB_LARGE_LIST" ]; then
      printf '%s\\n' 'Migrations to be applied:' '│ 0016_add_extra.sql │'
      head -c 1200000 /dev/zero | tr '\\000' '='
      printf '\\n'
    fi
    printf '%s\\n' "\${CF_STUB_LIST:-✅ No migrations to apply!}"
    ;;
  *"d1 time-travel info"*)
    [ -z "$CF_STUB_TT_RC" ] || exit "$CF_STUB_TT_RC"
    if [ -n "$CF_STUB_TT" ]; then
      printf '%s\\n' "$CF_STUB_TT"
    else
      printf '%s\\n' '{"bookmark": "00000097-0000000a-000050f1-feedface"}'
    fi
    ;;
  *"d1 migrations apply"*)
    echo APPLY-RAN
    [ -z "$CF_STUB_APPLY_RC" ] || exit "$CF_STUB_APPLY_RC"
    ;;
esac
`,
    { mode: 0o755 },
  )

  const preload = join(TMP, 'runtime-fixture.ts')
  writeFileSync(
    preload,
    `if (process.env.CF_STUB_OLD_RUNTIME) {
  Object.defineProperty(process.versions, 'bun', { value: '1.2.15' })
  process.loadEnvFile()
}
if (process.env.CF_STUB_CAPTURE_ERROR) {
  const childProcess = require('node:child_process')
  const spawnSync = childProcess.spawnSync
  childProcess.spawnSync = (command, args, options) => {
    const result = spawnSync(command, args, options)
    return command === 'bunx' && args[3] === 'list'
      ? { ...result, error: Object.assign(new Error('capture truncated'), { code: 'ENOBUFS' }) }
      : result
  }
  require('node:module').syncBuiltinESMExports()
}
`,
  )

  function spawn(command: string, args: string[], overrides: NodeJS.ProcessEnv): CfResult {
    writeFileSync(log, '')
    const result = spawnSync(command, args, {
      cwd: TMP,
      env: { ...env, ...overrides, BUN_OPTIONS: `--preload=${preload}` },
      encoding: 'utf8',
    })
    assert.ifError(result.error)
    assert.ok(result.status !== null, result.stderr)
    return { code: result.status, stdout: result.stdout, stderr: result.stderr }
  }

  function run(
    entry: CfEntry,
    overrides: NodeJS.ProcessEnv = {},
    args: readonly string[] = [],
  ): CfResult {
    const path = join(scripts, entry)
    return entry.endsWith('.sh')
      ? spawn('bash', [path], overrides)
      : spawn(
          process.execPath,
          ['--no-env-file', `--config=${join(fixture, config)}`, path, ...args],
          overrides,
        )
  }

  // A Product-owned Bash script in the fixture checkout, run the way a build command runs it.
  function runProduct(path: string, overrides: NodeJS.ProcessEnv = {}): CfResult {
    return spawn('bash', [join(fixture, path)], overrides)
  }

  function calls(...expected: string[]): void {
    assert.equal(readFileSync(log, 'utf8'), expected.map((call) => `${call}\n`).join(''))
  }

  return {
    fixture,
    manifest,
    pin,
    packageJson,
    sha: git('rev-parse', 'HEAD'),
    git,
    run,
    runProduct,
    calls,
  }
}
