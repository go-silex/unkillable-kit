import { spawnSync } from 'node:child_process'
import { closeSync, openSync } from 'node:fs'
import { join } from 'node:path'
import { statusOf } from './lib/hook-runtime.ts'

// Snapshot before leftover mutates the index (Roxabi/roxabi-boilerplate-cf#148).
const gitDir = spawnSync('git', ['rev-parse', '--git-dir'], {
  encoding: 'utf8',
  stdio: ['inherit', 'pipe', 'inherit'],
})
const status = statusOf(gitDir)
if (status !== 0) process.exit(status)
const file = openSync(join(gitDir.stdout.replace(/\n+$/, ''), 'lefthook-index-tree'), 'w')
try {
  process.exitCode = statusOf(
    spawnSync('git', ['write-tree'], { stdio: ['inherit', file, 'inherit'] }),
  )
} finally {
  closeSync(file)
}
