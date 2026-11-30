import { isUtf8 } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import { quoteGitPath } from './lib/git-path-quote.ts'
import { run, statusOf } from './lib/hook-runtime.ts'

// ACMR only: re-staging deletions would undo staged D entries.
const staged = spawnSync('git', ['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z'], {
  stdio: ['inherit', 'pipe', 'inherit'],
  maxBuffer: Infinity,
})
const status = statusOf(staged)
if (status !== 0) process.exit(status)
if (!isUtf8(staged.stdout)) {
  for (let start = 0; start < staged.stdout.length; ) {
    const end = staged.stdout.indexOf(0, start)
    const path = staged.stdout.subarray(start, end < 0 ? staged.stdout.length : end)
    if (!isUtf8(path)) {
      console.error(
        `lefthook-biome-staged: cannot restage ${quoteGitPath(path)} because its path is not valid UTF-8. Rename the file before committing.`,
      )
      process.exit(1)
    }
    start = end < 0 ? staged.stdout.length : end + 1
  }
}
const files = staged.stdout.toString('utf8').split('\0').slice(0, -1)
if (files.length > 0) {
  const formatted = run('bunx', [
    'biome',
    'check',
    '--write',
    '--no-errors-on-unmatched',
    '--files-ignore-unknown=true',
    '--',
    ...files,
  ])
  process.exitCode = formatted || run('git', ['--literal-pathspecs', 'add', '-u', '--', ...files])
}
