import { isUtf8 } from 'node:buffer'
import { rawRecords, stagedDiff } from './lib/checkout-ls-files.ts'
import { quoteGitPath } from './lib/git-path-quote.ts'
import { run, statusOf } from './lib/hook-runtime.ts'

// ACMR only: re-staging deletions would undo staged D entries.
const staged = stagedDiff('inherit')
const status = statusOf(staged)
if (status !== 0) process.exit(status)
if (!isUtf8(staged.stdout)) {
  for (const path of rawRecords(staged.stdout)) {
    if (!isUtf8(path)) {
      console.error(
        `lefthook-biome-staged: cannot restage ${quoteGitPath(path)} because its path is not valid UTF-8. Rename the file before committing.`,
      )
      process.exit(1)
    }
  }
}
const complete = staged.stdout.subarray(0, staged.stdout.lastIndexOf(0) + 1)
const files = Array.from(rawRecords(complete), (path) => path.toString('utf8'))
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
