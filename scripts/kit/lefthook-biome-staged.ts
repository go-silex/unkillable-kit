import { isUtf8 } from 'node:buffer'
import { lstatSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { gitOutput, rawRecords, stagedDiff } from './lib/checkout-ls-files.ts'
import { quoteGitPath } from './lib/git-path-quote.ts'
import { run, statusOf } from './lib/hook-runtime.ts'

function refuse(file: string, reason: string): never {
  console.error(`fix:staged: ${JSON.stringify(file)} ${reason}. No files changed.`)
  process.exit(1)
}

function requireFullyStaged(files: string[]): void {
  for (const file of files) {
    const stat = lstatSync(file, { throwIfNoEntry: false })
    if (!stat?.isFile() || stat.nlink !== 1 || realpathSync(file) !== resolve(file)) {
      refuse(file, 'is missing, linked or not a regular file')
    }
  }

  // Compare the bytes Biome will edit, not Git's cached stat or clean-filtered view.
  const root = process.cwd()
  const staged = gitOutput(root, 'git', process.env, [
    'rev-parse',
    ...files.map((file) => `:0:${file}`),
  ])
  const worktree = gitOutput(root, 'git', process.env, [
    'hash-object',
    '--no-filters',
    '--',
    ...files,
  ])
  if (staged.equals(worktree)) return

  const expected = staged.toString().split('\n')
  const actual = worktree.toString().split('\n')
  for (const [i, file] of files.entries()) {
    if (expected[i] !== actual[i])
      refuse(file, 'has unstaged changes; separate or stage them first')
  }
}

const target = process.argv[2]
if (!target) throw new Error('lefthook-biome-staged: missing snapshot path')
const fix = target === '--fix'
const staged = stagedDiff('ignore')
const status = statusOf(staged)
if (status) process.exit(status)
const files: string[] = []
for (const raw of rawRecords(staged.stdout)) {
  if (!isUtf8(raw)) {
    console.error(
      `lefthook-biome-staged: cannot check ${quoteGitPath(raw)} because its path is not valid UTF-8. Rename the file before committing.`,
    )
    process.exit(1)
  }
  files.push(raw.toString('utf8'))
}
if (files.length) {
  const biome = resolve(import.meta.dirname, '../../node_modules/.bin/biome')
  const args = ['check', '--no-errors-on-unmatched', '--files-ignore-unknown=true']
  if (fix) {
    requireFullyStaged(files)
    args.push('--write')
  }
  process.exitCode = run(biome, [...args, '--', ...files], { cwd: fix ? process.cwd() : target })
  if (!fix && process.exitCode) {
    console.error(
      'For formatting and safe fixes: bun run fix:staged\nReview and stage the fixes before committing.',
    )
  }
}
