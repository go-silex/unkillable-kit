import { spawnSync } from 'node:child_process'
import { closeSync, openSync } from 'node:fs'
import { indexSnapshotPath, statusOf } from './lib/hook-runtime.ts'

// Snapshot before leftover mutates the index (Roxabi/roxabi-boilerplate-cf#148).
const file = openSync(indexSnapshotPath(), 'w')
try {
  process.exitCode = statusOf(
    spawnSync('git', ['write-tree'], { stdio: ['inherit', file, 'inherit'] }),
  )
} finally {
  closeSync(file)
}
