import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = join(import.meta.dirname, '../..')
const git = Bun.which('git')
assert.ok(git, 'git must be available')
const revParse = (arg: string) =>
  execFileSync(git, ['rev-parse', arg], { cwd: root, encoding: 'utf8' }).trim()
const gitDir = revParse('--absolute-git-dir')
const sha = revParse('HEAD')
const fixture = mkdtempSync(join(tmpdir(), 'inheritance-preflight.'))
const bin = join(fixture, 'bin')
const work = join(fixture, 'work')
const product = join(work, 'config/product')
const marker = join(product, 'inheritance.json')

function runPreflight() {
  const result = spawnSync(
    process.execPath,
    [
      '--no-env-file',
      `--config=${join(root, 'config/kit/bunfig.gates.toml')}`,
      join(import.meta.dirname, 'inheritance-preflight.ts'),
    ],
    {
      cwd: work,
      env: { ...process.env, PATH: bin, GIT_DIR: gitDir, GIT_WORK_TREE: work },
      encoding: 'utf8',
    },
  )
  assert.ifError(result.error)
  return result
}

let passed = 0
let failed = 0
function test(name: string, contents?: string, refuse = false): void {
  try {
    if (contents !== undefined) writeFileSync(marker, contents)
    const result = runPreflight()
    if (refuse) {
      assert.notEqual(result.status, 0, `preflight unexpectedly accepted ${name}`)
    } else {
      process.stdout.write(result.stdout)
      process.stderr.write(result.stderr)
      assert.equal(result.status, 0)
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
  test('no marker')
  test('a known commit with surrounding whitespace', `{"upstreamCommit":" ${sha} "}\n`)
  test('an unknown commit', `{"upstreamCommit":"${'0'.repeat(40)}"}\n`, true)
  test('a missing upstreamCommit', '{}\n', true)
  test('invalid JSON', '{broken\n', true)
} finally {
  rmSync(fixture, { recursive: true, force: true })
}

console.log(`inheritance preflight fixtures: ${passed} passed, ${failed} failed`)
process.exitCode = failed ? 1 : 0
