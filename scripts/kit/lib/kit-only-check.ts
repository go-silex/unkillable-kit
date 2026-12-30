import { execFileSync } from 'node:child_process'
import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { parsePackageManifest } from './jsonc-strict.ts'
import { type KitOnly, kitOnly, kitOnlyPaths, productManifest } from './kit-only.ts'

type Input = {
  root: string
  git: string
  mode: 'kit' | 'product'
  baseRef?: string
  zonesPath: string
  canonicalZones: string
}

type Result = { omitFromDiff: string[]; failures: string[] }
const manifest = 'package.json'
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function git(input: Input, ...args: string[]) {
  return execFileSync(input.git, args, { cwd: input.root, stdio: ['ignore', 'pipe', 'pipe'] })
}

function show(input: Input, spec: string) {
  try {
    return decoder.decode(git(input, 'show', spec))
  } catch (error) {
    // A minimal Kit fixture may not yet have a HEAD or a staged policy.
    if ((error as { status?: number }).status === 128) return
    throw error
  }
}

function disk(path: string) {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return
  return decoder.decode(readFileSync(path))
}

function readPolicy(label: string, source?: string) {
  try {
    return source === undefined ? undefined : kitOnly(source)
  } catch (error) {
    throw new Error(
      `invalid kit_only in ${label}: ${error instanceof Error ? error.message : error}`,
    )
  }
}

function localPolicies(input: Input) {
  const canonical = join(input.root, input.canonicalZones)
  const policies = new Map<string, KitOnly | undefined>()
  policies.set('worktree', readPolicy('worktree', disk(input.zonesPath)))
  if (canonical !== input.zonesPath)
    policies.set('canonical worktree', readPolicy('canonical worktree', disk(canonical)))
  for (const [label, prefix] of [
    ['index', ':'],
    ['HEAD', 'HEAD:'],
  ]) {
    policies.set(label, readPolicy(label, show(input, `${prefix}${input.canonicalZones}`)))
  }
  return policies
}

function checkFiles(input: Input, policy: KitOnly, result: Result) {
  const paths = kitOnlyPaths(policy)
  const list = (...args: string[]) =>
    new Set(
      git(input, ...args, '--', ...paths)
        .toString('latin1')
        .split('\0'),
    )
  const head = list('ls-tree', '-z', '--name-only', 'HEAD')
  const index = list('ls-files', '-z')
  for (const file of policy.files) {
    const entry = lstatSync(join(input.root, file), { throwIfNoEntry: false })
    const seen = { HEAD: head.has(file), index: index.has(file), disk: !!entry }
    const kit = input.mode === 'kit'
    const wrong = Object.entries(seen)
      .filter(([, present]) => present !== kit)
      .map(([label]) => label)
    if (kit) {
      if (wrong.length) throw new Error(`kit_only file missing from ${wrong[0]}: ${file}`)
      if (!entry?.isFile()) throw new Error(`kit_only file must be regular: ${file}`)
    } else if (wrong.length) {
      result.failures.push(`kit_only file reappeared in ${wrong.join(', ')}: ${file}`)
    } else result.omitFromDiff.push(file)
  }
}

function scripts(source?: string): Record<string, unknown> | undefined {
  if (!source) return
  try {
    const parsed = parsePackageManifest(source)
    if (parsed && typeof parsed === 'object' && 'scripts' in parsed) {
      const value = parsed.scripts
      if (value && typeof value === 'object' && !Array.isArray(value))
        return value as Record<string, unknown>
    }
  } catch {
    // Report alongside the other protected-path failures.
  }
}

function checkCommands(
  policy: KitOnly,
  label: string,
  source: string | undefined,
  expected: string | undefined,
  failures: string[],
) {
  const current = scripts(source)
  if (!expected) {
    for (const name of policy.scripts) {
      if (typeof current?.[name] !== 'string' || !current[name])
        throw new Error(`kit_only script missing from ${label}: ${name}`)
    }
    return
  }
  if (!current) {
    failures.push(`required package.json scripts missing in ${label}`)
    return
  }
  for (const name of policy.scripts) {
    if (Object.hasOwn(current, name)) failures.push(`kit_only script retained in ${label}: ${name}`)
  }
  for (const name of Object.keys(scripts(expected) ?? {})) {
    if (!Object.hasOwn(current, name))
      failures.push(`required package.json script dropped in ${label}: ${name}`)
  }
}

/** A Product exception may cover other manifest edits, never a restored tool or a missing command. */
function checkManifest(input: Input, policy: KitOnly, result: Result) {
  let expected: string | undefined
  if (input.mode === 'product') {
    const parent = show(input, `${input.baseRef}:${manifest}`)
    if (!parent) throw new Error('inherited package.json is missing')
    expected = productManifest(parent, policy)
  }
  const copies = {
    HEAD: show(input, `HEAD:${manifest}`),
    index: show(input, `:${manifest}`),
    disk: disk(join(input.root, manifest)),
  }
  let exact = true
  for (const [label, source] of Object.entries(copies)) {
    if (expected && source === expected) continue
    exact = false
    checkCommands(policy, label, source, expected, result.failures)
  }
  if (exact) result.omitFromDiff.push(manifest)
}

export function assertKitOnly(input: Input): Result {
  const result: Result = { omitFromDiff: [], failures: [] }
  const local = localPolicies(input)
  const product = input.mode === 'product'
  // Historical parents predate kit_only. No Product copy can narrow an inherited list.
  let policy: KitOnly | undefined
  if (product) {
    const source = show(input, `${input.baseRef}:${input.canonicalZones}`)
    if (source === undefined) throw new Error('inherited zones are missing')
    policy = readPolicy('inherited pin', source)
  } else policy = [...local.values()].find(Boolean)
  if (!policy) return result
  for (const [label, candidate] of local) {
    if (isDeepStrictEqual(candidate, policy)) continue
    if (!product) throw new Error(`kit_only policy differs across ${label}`)
    result.failures.push(`kit_only policy differs from inherited pin (${label})`)
  }
  checkFiles(input, policy, result)
  checkManifest(input, policy, result)
  return result
}
