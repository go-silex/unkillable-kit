import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { parseJsoncStrict } from '../lib/jsonc-strict'
import { type Dict, record } from './input'
import { historicalLockPolicy, type Policy } from './policy'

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

export type Base = { label: string; packages?: Dict; npmrc?: string; policy?: Policy }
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

function baseNpmrc(run: (...args: string[]) => string | undefined, rev: string) {
  const entry = run('ls-tree', rev, '--', '.npmrc')
  if (entry === '') return ''
  // Symlinks and unreadable entries cannot establish equality with the current settings.
  if (entry && /^100(?:644|755) blob [\da-f]+\t\.npmrc\n$/.test(entry)) {
    return run('cat-file', 'blob', `${rev}:.npmrc`)
  }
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
    const blob = (path: string) => run('cat-file', 'blob', `${rev}:${path}`)
    const npmrc = baseNpmrc(run, rev)
    let policy: Policy | undefined
    try {
      policy = historicalLockPolicy(blob)
    } catch {
      // Without a readable policy, base registry bindings cannot establish equality.
    }
    return {
      label: rev,
      packages: record(lock.packages, 'base bun.lock packages'),
      ...(npmrc === undefined ? {} : { npmrc }),
      ...(policy === undefined ? {} : { policy }),
    }
  } catch {
    return allRows(`cannot parse bun.lock at ${rev}`)
  }
}
