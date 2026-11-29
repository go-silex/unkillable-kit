import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

export const ROOT = resolve(import.meta.dirname, '../../..')
export const CONFIG = 'config/kit/bunfig.gates.toml'

type Result = { status: number | null; output: string }

function gitEnv(home: string): NodeJS.ProcessEnv {
  // Do not let the caller's hooks, Git config, or alternate index reach a fixture.
  return {
    PATH: process.env.PATH,
    HOME: home,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_COUNT: '3',
    GIT_CONFIG_KEY_0: 'maintenance.auto',
    GIT_CONFIG_VALUE_0: 'false',
    GIT_CONFIG_KEY_1: 'gc.auto',
    GIT_CONFIG_VALUE_1: '0',
    GIT_CONFIG_KEY_2: 'core.hooksPath',
    GIT_CONFIG_VALUE_2: '/dev/null',
  }
}

export function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}

export function git(cwd: string, ...args: string[]): void {
  const result = spawnSync('git', args, { cwd, env: gitEnv(cwd), encoding: 'utf8' })
  assert.equal(result.status, 0, result.error?.message ?? result.stderr)
}

export function repo(cwd: string, name: string): string {
  mkdirSync(join(cwd, 'apps'), { recursive: true })
  mkdirSync(join(cwd, 'packages'))
  git(cwd, 'init', '-q')
  git(cwd, 'config', 'user.email', `${name}@example.com`)
  git(cwd, 'config', 'user.name', name)
  write(join(cwd, 'README'), 'x\n')
  git(cwd, 'add', 'README')
  git(cwd, 'commit', '-qm', 'init')
  return cwd
}

export function run(
  cwd: string,
  args: string[],
  env: NodeJS.ProcessEnv = {},
  rawPath?: [key: string, prefix: string, suffix: string],
): Result {
  // JS cannot place invalid UTF-8 in envp; plant the original byte in a POSIX shell.
  const launch = rawPath
    ? [
        'sh',
        '-c',
        'key=$1; value="$2$(printf "\\377")$3"; shift 3; exec env "$key=$value" "$@"',
        'raw-path',
        ...rawPath,
        process.execPath,
        ...args,
      ]
    : [process.execPath, ...args]
  const result = spawnSync(launch[0], launch.slice(1), {
    cwd,
    env: { ...gitEnv(cwd), ...env },
    encoding: 'utf8',
  })
  if (result.error) throw result.error
  return { status: result.status, output: `${result.stdout}${result.stderr}` }
}

export function gate(
  cwd: string,
  script: string,
  env: NodeJS.ProcessEnv = {},
  rawPath?: [key: string, prefix: string, suffix: string],
): Result {
  return run(
    cwd,
    ['--no-env-file', `--config=${join(ROOT, CONFIG)}`, 'run', join(ROOT, 'scripts/kit', script)],
    env,
    rawPath,
  )
}

export function expectExit(result: Result, expected: number, tag?: RegExp | string): void {
  assert.equal(result.status, expected, result.output)
  if (tag instanceof RegExp) assert.match(result.output, tag)
  else if (tag) assert.ok(result.output.includes(tag), `missing ${tag} in:\n${result.output}`)
}

export function suite(
  title: string,
  fixtures: (tmp: string, test: (name: string, body: () => void) => void) => void,
): void {
  console.log(`== ${title} ==`)
  const tmp = mkdtempSync(join(tmpdir(), 'kit-quality-'))
  let passed = 0
  let failed = 0
  try {
    fixtures(tmp, (name, body) => {
      try {
        body()
        console.log(`  PASS: ${name}`)
        passed++
      } catch (error) {
        console.error(`  FAIL: ${name}: ${error instanceof Error ? error.message : String(error)}`)
        failed++
      }
    })
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
  console.log(`== summary: ${passed} passed, ${failed} failed ==`)
  process.exitCode = failed ? 1 : 0
}
