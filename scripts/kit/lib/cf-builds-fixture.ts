import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { closeSync, cpSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export type CfEntry =
  | 'install-monorepo.ts'
  | 'api-deploy.ts'
  | 'web-build.ts'
  | 'require-bun-version.sh'
  | 'require-deploy-sha.sh'
export type CfResult = { code: number | null; out: string }

export function cloudflareFixture(ROOT: string, TMP: string) {
  const fixture = join(TMP, 'repo')
  const bin = join(TMP, 'bin')
  const log = join(TMP, 'calls.log')
  const output = join(TMP, 'output.log')
  const scripts = join(fixture, 'scripts/kit/cf-builds')
  const config = 'config/kit/bunfig.gates.toml'
  const manifest = join(fixture, 'package.json')
  const pin = '9.8.7'
  const packageJson = (spec: string) =>
    `{\n  "name": "fixture",\n  "packageManager": "bun@${spec}"\n}\n`
  const env: NodeJS.ProcessEnv = {
    PATH: `${bin}:/usr/bin:/bin`,
    HOME: TMP,
    BUN_INSTALL: TMP,
    CF_BUILDS_TEST_LOG: log,
    CF_BUILDS_REAL_BUN: process.execPath,
    KIT_SHOWCASE_DEPLOY: '1',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  }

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

  function run(entry: CfEntry, overrides: NodeJS.ProcessEnv = {}): CfResult {
    const path = join(scripts, entry)
    const [command, ...args] = entry.endsWith('.sh')
      ? ['bash', path]
      : [process.execPath, '--no-env-file', `--config=${join(fixture, config)}`, path]
    writeFileSync(log, '')
    // One file descriptor for stdout and stderr preserves ordering just as 2>&1 did.
    const fd = openSync(output, 'w')
    try {
      const result = spawnSync(command, args, {
        cwd: TMP,
        env: { ...env, ...overrides },
        stdio: ['ignore', fd, fd],
      })
      const out = readFileSync(output, 'utf8')
      assert.ifError(result.error)
      assert.notEqual(result.status, null, out)
      return { code: result.status, out }
    } finally {
      closeSync(fd)
    }
  }

  function calls(...expected: string[]): void {
    assert.equal(readFileSync(log, 'utf8'), expected.map((call) => `${call}\n`).join(''))
  }

  function runShaShim() {
    // Use separate streams here: a Product captures stdout as the Wrangler tag.
    writeFileSync(log, '')
    return spawnSync('bash', [join(scripts, 'require-deploy-sha.sh')], {
      cwd: TMP,
      env,
      encoding: 'utf8',
    })
  }

  return {
    fixture,
    manifest,
    pin,
    packageJson,
    sha: git('rev-parse', 'HEAD'),
    git,
    run,
    calls,
    runShaShim,
  }
}
