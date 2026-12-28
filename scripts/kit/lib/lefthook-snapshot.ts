import { isUtf8 } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import { lstatSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { rawRecords, stagedDiff } from './checkout-ls-files.ts'
import { quoteGitPath } from './git-path-quote.ts'
import { statusOf } from './hook-runtime.ts'

export function materializeStaged(root: string, snapshot: string, env: NodeJS.ProcessEnv): number {
  const paths = stagedDiff('ignore', { cwd: root, env })
  if (statusOf(paths)) return statusOf(paths)
  for (const raw of rawRecords(paths.stdout)) {
    if (!isUtf8(raw)) {
      console.error(
        `lefthook-biome-staged: cannot check ${quoteGitPath(raw)} because its path is not valid UTF-8. Rename the file before committing.`,
      )
      return 1
    }
    const path = raw.toString('utf8')
    const destination = join(snapshot, path)
    const stat = lstatSync(destination, { throwIfNoEntry: false })
    if (!(stat && (stat.isFile() || stat.isSymbolicLink()))) continue
    const blob = spawnSync('git', ['show', `:${path}`], {
      cwd: root,
      env,
      stdio: ['ignore', 'pipe', 'inherit'],
      maxBuffer: Infinity,
    })
    if (statusOf(blob)) return statusOf(blob)
    rmSync(destination)
    writeFileSync(destination, blob.stdout)
  }
  return 0
}
