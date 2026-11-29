import { spawnSync } from 'node:child_process'
import { readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { run, statusOf } from './lib/hook-runtime.ts'

const gitDir = spawnSync('git', ['rev-parse', '--git-dir'], {
  encoding: 'utf8',
  stdio: ['inherit', 'pipe', 'inherit'],
})
const status = statusOf(gitDir)
if (status !== 0) process.exit(status)
const file = join(gitDir.stdout.replace(/\n+$/, ''), 'lefthook-index-tree')
if (statSync(file, { throwIfNoEntry: false })?.isFile()) {
  const tree = readFileSync(file, 'utf8').replace(/\n+$/, '')
  rmSync(file, { force: true })
  if (tree) process.exitCode = run('git', ['read-tree', tree])
}
