import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { parseJsoncStrict } from '../lib/jsonc-strict'
import { type Dict, record } from './input'
import { historicalLockPolicy, type Policy } from './policy'
import { parseReleaseAge } from './release-age'

export type Git = (root: string, args: string[]) => string | undefined

const git: Git = (root, args) => {
  const result = spawnSync('git', ['-C', root, '--no-replace-objects', ...args], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
  if (result.status === 0) return result.stdout
}

export function parseAll(args: readonly string[]): boolean {
  if (args.length === 0) return false
  if (args.length === 1 && args[0] === '--all') return true
  throw new Error('unknown arguments; use lock-provenance:check with no arguments or --all')
}

function pushBefore(env: NodeJS.ProcessEnv): string | undefined {
  if (!env.GITHUB_EVENT_PATH) return
  try {
    const { before } = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'))
    if (typeof before === 'string' && /^[\da-f]{40}$/i.test(before) && !/^0+$/.test(before)) {
      return before.toLowerCase()
    }
  } catch {
    // A missing or malformed event cannot narrow the check.
  }
}

export type Base = {
  label: string
  packages?: Dict
  npmrc?: string
  policy?: Policy
  age?: ReturnType<typeof parseReleaseAge>
}
const allRows = (why: string): Base => ({ label: `none (${why})` })

function baseRevision(
  run: (...args: string[]) => string | undefined,
  env: NodeJS.ProcessEnv,
): { rev: string } | { reason: string } {
  if (env.GITHUB_ACTIONS !== 'true') {
    if (!run('rev-parse', '--verify', 'origin/HEAD^{commit}')) {
      return { reason: 'missing origin/HEAD; run git remote set-head origin --auto' }
    }
    const rev = run('merge-base', 'HEAD', 'origin/HEAD')?.trim()
    return rev ? { rev } : { reason: 'no merge-base with origin/HEAD' }
  } else if (env.GITHUB_EVENT_NAME === 'pull_request') {
    const [head, first, second, ...others] =
      run('rev-list', '--parents', '-n', '1', 'HEAD')?.trim().split(/\s+/) ?? []
    if (!head || head !== env.GITHUB_SHA || !first || !second || others.length) {
      return { reason: 'pull request HEAD is not the two-parent merge at GITHUB_SHA' }
    }
    return { rev: first }
  } else if (env.GITHUB_EVENT_NAME === 'push') {
    const rev = pushBefore(env)
    if (rev && run('cat-file', '-t', rev)?.trim() === 'commit') return { rev }
    return { reason: 'push before is missing or not an existing commit' }
  }
  return { reason: 'no base for this GitHub event' }
}

function treeFile(run: (...args: string[]) => string | undefined, rev: string, file: string) {
  const entry = run('ls-tree', rev, '--', file)
  if (entry === '') return
  // A blob's type alone does not exclude symlinks; inspect its mode as well.
  if (/^100(?:644|755) blob [\da-f]+\t/.test(entry ?? '') && entry?.endsWith(`\t${file}\n`)) {
    const text = run('cat-file', 'blob', `${rev}:${file}`)
    if (text !== undefined) return text
  }
  throw new Error(`${file} is not a readable regular file at the base`)
}

export function resolveBase(
  root: string,
  all: boolean,
  env: NodeJS.ProcessEnv = process.env,
  runGit: Git = git,
): Base {
  if (all) return allRows('--all')
  const run = (...args: string[]) => runGit(root, args)
  const base = baseRevision(run, env)
  if ('reason' in base) return allRows(base.reason)
  const { rev } = base
  const text = run('cat-file', 'blob', `${rev}:bun.lock`)
  if (text === undefined) return allRows(`no bun.lock at ${rev}`)
  try {
    const lock = record(parseJsoncStrict(text), 'base bun.lock')
    let npmrc: string | undefined
    try {
      npmrc = treeFile(run, rev, '.npmrc') ?? ''
    } catch {
      // An unreadable file has unknown bindings; only an absent file has defaults.
    }
    let policy: Policy | undefined
    try {
      policy = historicalLockPolicy((file) => treeFile(run, rev, file))
    } catch {
      // Without a readable policy, base registry bindings cannot establish equality.
    }
    let age: Base['age']
    try {
      if (policy) age = parseReleaseAge(treeFile(run, rev, 'bunfig.toml'), policy.ageExcludes)
    } catch {
      // Unknown historical age settings cannot prove that a version was old enough.
    }
    return {
      label: rev,
      packages: record(lock.packages, 'base bun.lock packages'),
      ...(npmrc === undefined ? {} : { npmrc }),
      ...(policy === undefined ? {} : { policy }),
      ...(age === undefined ? {} : { age }),
    }
  } catch {
    return allRows(`cannot parse bun.lock at ${rev}`)
  }
}
