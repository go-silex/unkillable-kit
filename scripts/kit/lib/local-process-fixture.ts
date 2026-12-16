import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { appendFileSync, chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

export function testInFlightGitDestination(root: string, remote: string, temp: string) {
  if (process.platform !== 'linux') return
  const other = join(temp, 'other.git')
  const output = join(temp, 'hook-output.json')
  const script = join(temp, 'hook-check.ts')
  const hook = join(root, '.git/hooks/pre-push')
  const processModule = resolve(import.meta.dir, '../root-gate-local-process.ts')
  const selectionModule = resolve(import.meta.dir, '../root-gate-local-selection.ts')
  execFileSync('git', ['init', '-q', '--bare', other])
  writeFileSync(
    script,
    `
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { readGitPrePushDestination } from ${JSON.stringify(processModule)}
import { localCoverageSelection } from ${JSON.stringify(selectionModule)}
const updates = await Bun.stdin.text()
if (process.env.MUTATE_URL) execFileSync('git', ['config', 'remote.origin.pushurl', process.env.MUTATE_URL])
const destination = readGitPrePushDestination('origin')
const selection = localCoverageSelection(${JSON.stringify(root)}, 'origin', updates, ['apps/product'])
writeFileSync(${JSON.stringify(output)}, JSON.stringify({ destination, selection }))
`,
  )
  writeFileSync(
    hook,
    `#!/bin/sh\nvars=$(git rev-parse --local-env-vars)\nunset $vars\n${JSON.stringify(process.execPath)} ${JSON.stringify(script)}\nresult=$?\nexit "$result"\n`,
  )
  chmodSync(hook, 0o755)
  const push = (ref: string, overrides: string[] = [], mutate?: string) => {
    const result = spawnSync('git', [...overrides, 'push', 'origin', `HEAD:refs/heads/${ref}`], {
      cwd: root,
      env: { ...process.env, FIXTURE_GITHUB: '0', MUTATE_URL: mutate },
      encoding: 'utf8',
    })
    assert.equal(result.status, 0, result.stdout + result.stderr)
    return JSON.parse(readFileSync(output, 'utf8')) as {
      destination: string | null
      selection: { narrow: boolean; reason?: string }
    }
  }
  try {
    const normal = push('proof-normal')
    assert.equal(normal.destination, remote)
    assert.equal(normal.selection.reason, 'fork repository or unproven non-fork target')
    const override = push('proof-override', ['-c', `remote.origin.pushurl=${other}`])
    assert.equal(override.destination, other)
    assert.deepEqual(override.selection, {
      narrow: false,
      reason: 'in-flight push destination unavailable or differs',
    })
    const changed = push('proof-mutated', [], other)
    assert.equal(changed.destination, remote)
    assert.deepEqual(changed.selection, {
      narrow: false,
      reason: 'in-flight push destination unavailable or differs',
    })
    spawnSync('git', ['config', '--unset', 'remote.origin.pushurl'], { cwd: root, stdio: 'ignore' })
    appendFileSync(join(root, '.git/info/exclude'), '\n/lefthook.yml\n/.lefthook/\n')
    mkdirSync(join(root, '.lefthook/pre-push'), { recursive: true })
    writeFileSync(join(root, '.lefthook/pre-push/validate.sh'), readFileSync(hook))
    writeFileSync(
      join(root, 'lefthook.yml'),
      `pre-push:\n  scripts:\n    "validate.sh":\n      runner: bash\n      args: '"{1}"'\n      use_stdin: true\n`,
    )
    const installed = spawnSync('lefthook', ['install'], { cwd: root, encoding: 'utf8' })
    assert.equal(installed.status, 0, installed.stdout + installed.stderr)
    const realHook = push('proof-lefthook')
    assert.equal(realHook.destination, remote)
  } finally {
    spawnSync('git', ['config', '--unset', 'remote.origin.pushurl'], { cwd: root, stdio: 'ignore' })
    rmSync(hook, { force: true })
    rmSync(join(root, '.lefthook'), { recursive: true, force: true })
    rmSync(join(root, 'lefthook.yml'), { force: true })
  }
}
