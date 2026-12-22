import { parseJsoncStrict } from '../lib/jsonc-strict'
import { type Git, gitBase } from './git-base'
import { type Dict, record } from './input'
import { historicalLockPolicy, type Policy } from './policy'
import { parseReleaseAge } from './release-age'

export function parseAll(args: readonly string[]): boolean {
  if (args.length === 0) return false
  if (args.length === 1 && args[0] === '--all') return true
  throw new Error('unknown arguments; use lock-provenance:check with no arguments or --all')
}

export type Base = {
  label: string
  packages?: Dict
  npmrc?: string
  policy?: Policy
  age?: ReturnType<typeof parseReleaseAge>
}
const allRows = (why: string): Base => ({ label: `none (${why})` })

export function resolveBase(
  root: string,
  all: boolean,
  env: NodeJS.ProcessEnv = process.env,
  runGit?: Git,
): Base {
  if (all) return allRows('--all')
  const base = gitBase(root, env, runGit)
  if ('reason' in base) return allRows(base.reason)
  const { rev, file } = base
  const text = base.blob('bun.lock')
  if (text === undefined) return allRows(`no bun.lock at ${rev}`)
  try {
    const lock = record(parseJsoncStrict(text), 'base bun.lock')
    let npmrc: string | undefined
    try {
      npmrc = file('.npmrc') ?? ''
    } catch {
      // An unreadable file has unknown bindings; only an absent file has defaults.
    }
    let policy: Policy | undefined
    try {
      policy = historicalLockPolicy(file)
    } catch {
      // Without a readable policy, base registry bindings cannot establish equality.
    }
    let age: Base['age']
    try {
      if (policy) age = parseReleaseAge(file('bunfig.toml'), policy.ageExcludes)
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
