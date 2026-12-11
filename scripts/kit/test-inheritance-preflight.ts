import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inheritancePreflight } from './inheritance-preflight'

const root = join(import.meta.dirname, '../..')
const git = Bun.which('git')
assert.ok(git, 'git must be available')
const fixture = mkdtempSync(join(tmpdir(), 'inheritance-preflight.'))
const bin = join(fixture, 'bin')
const work = join(fixture, 'work')
const product = join(work, 'config/product')
const marker = join(product, 'inheritance.json')
// Hooks can export both repository paths and configuration for their caller.
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
  HOME: fixture,
  XDG_CONFIG_HOME: join(fixture, 'xdg'),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Fixture',
  GIT_AUTHOR_EMAIL: 'fixture@example.com',
  GIT_COMMITTER_NAME: 'Fixture',
  GIT_COMMITTER_EMAIL: 'fixture@example.com',
  GIT_AUTHOR_DATE: '2024-01-01T00:00:00Z',
  GIT_COMMITTER_DATE: '2024-01-01T00:00:00Z',
}
const fixtureGit = (...args: string[]) =>
  execFileSync(git, args, { cwd: work, env, encoding: 'utf8' }).trim()

function runPreflight() {
  const result = spawnSync(
    process.execPath,
    [
      '--no-install',
      '--no-env-file',
      `--config=${join(root, 'config/kit/bunfig.gates.toml')}`,
      join(import.meta.dirname, 'inheritance-preflight.ts'),
    ],
    {
      cwd: work,
      env: { ...env, PATH: bin },
      encoding: 'utf8',
    },
  )
  assert.ifError(result.error)
  return result
}

let passed = 0
let failed = 0
function test(name: string, contents?: string, refuse = false, cli = false): void {
  try {
    if (contents !== undefined) writeFileSync(marker, contents)
    const result = cli ? runPreflight() : undefined
    if (result?.stdout) process.stdout.write(result.stdout)
    const status = result ? result.status : inheritancePreflight(work, { ...env, PATH: bin })
    if (refuse) {
      assert.notEqual(status, 0, `preflight unexpectedly accepted ${name}`)
    } else {
      assert.equal(status, 0)
    }
    console.log(`PASS: ${name}`)
    passed++
  } catch (error) {
    console.error(`FAIL: ${name}: ${String(error)}`)
    failed++
  }
}

try {
  mkdirSync(bin)
  mkdirSync(product, { recursive: true })
  symlinkSync(git, join(bin, 'git'))
  fixtureGit('init', '-q', '--object-format=sha1')
  fixtureGit(
    '-c',
    'maintenance.auto=false',
    '-c',
    'gc.auto=0',
    'commit',
    '-qm',
    'inheritance fixture',
    '--allow-empty',
  )
  const sha = fixtureGit('rev-parse', 'HEAD')
  test('no marker')
  test('a known commit with surrounding whitespace', `{"upstreamCommit":" ${sha} "}\n`, false, true)
  test('an unknown commit', `{"upstreamCommit":"${'0'.repeat(40)}"}\n`, true, true)
  test('a missing upstreamCommit', '{}\n', true)
  test('invalid JSON', '{broken\n', true)
} finally {
  rmSync(fixture, { recursive: true, force: true })
}

console.log(`inheritance preflight fixtures: ${passed} passed, ${failed} failed`)
process.exitCode = failed ? 1 : 0
