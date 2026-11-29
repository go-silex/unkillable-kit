import { readFileSync, rmSync, statSync } from 'node:fs'
import { indexSnapshotPath, run } from './lib/hook-runtime.ts'

const file = indexSnapshotPath()
if (statSync(file, { throwIfNoEntry: false })?.isFile()) {
  const tree = readFileSync(file, 'utf8').replace(/\n+$/, '')
  rmSync(file, { force: true })
  if (tree) process.exitCode = run('git', ['read-tree', tree])
}
