import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parsePackageManifest } from './lib/jsonc-strict'
import {
  productCompatToolConfigFiles,
  productCompatToolingTasks,
  type ToolingScope,
  toolingShardCount,
} from './lib/tooling-shards.ts'
import {
  committedPaths,
  hasAppManifestAt,
  keepsFullSelection,
  productOwnedPath,
  pullRequestCheckout,
} from './root-gate-ci-context'
import { kitAppPrefixes } from './root-gate-enrollment'
import { toolingPlan } from './root-gate-tooling'

const defaultExceptionsFile = 'config/product/zero-edit-exceptions.json'
const compatConfigFiles = new Set<string>(productCompatToolConfigFiles)
const fullBarProductFiles = new Set<string>([
  'config/product/inheritance.json',
  'config/product/omitted-kit-apps.json',
  'config/product/coverage-order.txt',
  'config/product/coverage-partitions.txt',
  'config/product/coverage-file-weights.json',
  'config/product/lock-policy.json',
])

export type ResolvedToolingScope = {
  scope: ToolingScope
  tasks: string[]
  count: number
  reason: string
}

function fullScope(
  role: 'kit' | 'product',
  fullTasks: string[],
  reason: string,
): ResolvedToolingScope {
  return {
    scope: 'full',
    tasks: fullTasks,
    count: toolingShardCount(role, 'full'),
    reason,
  }
}

function readStrictObject(path: string): Record<string, unknown> | undefined {
  if (!lstatSync(path).isFile()) return undefined
  const value = parsePackageManifest(readFileSync(path, 'utf8'))
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function isRelativePath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    !value.startsWith('/') &&
    !value.includes('\\') &&
    !value.split('/').some((part) => !part || part === '.' || part === '..')
  )
}

type ExceptionsFileResult = { ok: true; exceptionsFile: string } | { ok: false; reason: string }
type ExceptionsCheck =
  | { ok: true; exceptionsFile: string; activeExceptions: ReadonlySet<string> }
  | { ok: false; reason: string }

function resolveExceptionsFile(root: string): ExceptionsFileResult {
  try {
    const zones = readStrictObject(join(root, 'config/kit/zero-edit-zones.json'))
    if (!zones) return { ok: false, reason: 'invalid zero-edit zones' }
    if (zones.exceptions_file === undefined)
      return { ok: true, exceptionsFile: defaultExceptionsFile }
    if (!isRelativePath(zones.exceptions_file))
      return { ok: false, reason: 'invalid zero-edit exceptions path' }
    return { ok: true, exceptionsFile: zones.exceptions_file }
  } catch {
    return { ok: false, reason: 'unreadable zero-edit zones' }
  }
}

const requiredExceptionStrings = [
  'path',
  'reason',
  'owner',
  'expires',
  'ticket',
  'why_not_alternative',
] as const

function parseCalendarDay(iso: string): number | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso)
  if (!match) return undefined
  const [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])]
  const date = new Date(Date.UTC(y, m - 1, d))
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d)
    return undefined
  return date.getTime()
}

function todayCutoffMs(): number {
  const now = new Date()
  const localMidnight = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())
  const utcMidnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
  return Math.max(localMidnight, utcMidnight)
}

function validateExceptionMetadata(entry: Record<string, unknown>): string | undefined {
  for (const key of requiredExceptionStrings) {
    if (typeof entry[key] !== 'string' || entry[key].trim().length === 0)
      return `invalid zero-edit exception field: ${key}`
  }
  if ((entry.reason as string).trim().length < 10) return 'zero-edit exception reason too short'
  if ((entry.why_not_alternative as string).trim().length < 10)
    return 'zero-edit exception why_not_alternative too short'
  const alts = entry.alternatives_considered
  if (
    !Array.isArray(alts) ||
    alts.length === 0 ||
    !alts.every((item) => typeof item === 'string' && item.trim().length > 0)
  )
    return 'invalid zero-edit exception alternatives'
  return undefined
}

function validateCompatException(
  raw: unknown,
  seen: Set<string>,
  cutoffMs: number,
): { ok: true; path: string } | { ok: false; reason: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    return { ok: false, reason: 'invalid zero-edit exception entry' }
  const entry = raw as Record<string, unknown>
  const metaErr = validateExceptionMetadata(entry)
  if (metaErr) return { ok: false, reason: metaErr }
  const entryPath = entry.path as string
  if (!isRelativePath(entryPath)) return { ok: false, reason: 'invalid zero-edit exception path' }
  if (seen.has(entryPath))
    return { ok: false, reason: `duplicate zero-edit exception: ${entryPath}` }
  if (!compatConfigFiles.has(entryPath))
    return { ok: false, reason: `zero-edit exception outside compat scope: ${entryPath}` }
  const expiresMs = parseCalendarDay(entry.expires as string)
  if (expiresMs === undefined)
    return { ok: false, reason: `invalid zero-edit exception expiry: ${entryPath}` }
  if (expiresMs < cutoffMs)
    return { ok: false, reason: `expired zero-edit exception: ${entryPath}` }
  return { ok: true, path: entryPath }
}

function checkCompatExceptions(root: string): ExceptionsCheck {
  const resolved = resolveExceptionsFile(root)
  if (!resolved.ok) return resolved
  const activeExceptions = new Set<string>()
  const fullPath = join(root, resolved.exceptionsFile)
  if (!existsSync(fullPath)) return { ...resolved, activeExceptions }
  try {
    const doc = readStrictObject(fullPath)
    if (doc?.version !== 1 || !Array.isArray(doc.exceptions))
      return { ok: false, reason: 'invalid zero-edit exceptions file' }
    const cutoffMs = todayCutoffMs()
    for (const raw of doc.exceptions as unknown[]) {
      const checked = validateCompatException(raw, activeExceptions, cutoffMs)
      if (!checked.ok) return checked
      activeExceptions.add(checked.path)
    }
  } catch {
    return { ok: false, reason: 'unreadable zero-edit exceptions file' }
  }
  return { ...resolved, activeExceptions }
}

function firstFullBarPath(
  root: string,
  paths: string[],
  revisions: readonly string[],
  exceptionsFile: string,
  activeExceptions: ReadonlySet<string>,
): string | undefined {
  const kitApps = kitAppPrefixes(root)
  const apps = new Map<string, boolean>()
  const isProductApp = (workspace: string) => {
    const cached = apps.get(workspace)
    if (cached !== undefined) return cached
    const owned = revisions.some((rev) => hasAppManifestAt(root, rev, workspace))
    apps.set(workspace, owned)
    return owned
  }
  for (const path of paths) {
    if (activeExceptions.has(path)) continue
    if (
      path === exceptionsFile ||
      fullBarProductFiles.has(path) ||
      /^apps\/[^/]+\/package\.json$/.test(path) ||
      /(?:^|\/)\.git(?:attributes|modules)$/.test(path)
    )
      return path
    if (!productOwnedPath(path, kitApps, isProductApp)) return path
  }
  return undefined
}

function collectPullRequestDiff(
  root: string,
  pr: NonNullable<ReturnType<typeof pullRequestCheckout>>,
): { ok: true; paths: string[]; revisions: string[] } | { ok: false; reason: string } {
  if (keepsFullSelection(root, pr.base, pr.checkout))
    return { ok: false, reason: 'Kit upgrade or symlink' }
  if (pr.baseAdvanced && keepsFullSelection(root, pr.baseParent, pr.checkout))
    return { ok: false, reason: 'Kit upgrade or symlink on advanced base' }
  const eventPaths = committedPaths(root, pr.base, pr.checkout)
  if (eventPaths.length === 0) return { ok: false, reason: 'empty pull-request diff' }
  if (!pr.baseAdvanced) return { ok: true, paths: eventPaths, revisions: [pr.checkout, pr.base] }
  const parentPaths = committedPaths(root, pr.baseParent, pr.checkout)
  if (parentPaths.length === 0)
    return { ok: false, reason: 'empty pull-request diff against base parent' }
  return {
    ok: true,
    paths: [...new Set([...eventPaths, ...parentPaths])],
    revisions: [pr.checkout, pr.base, pr.baseParent],
  }
}

/**
 * Resolves the `validate:tooling` task list and shard count for the current checkout.
 * Kit mode always runs the full Kit contract. Product mode narrows to `product-compat` only on a
 * verified hosted pull request whose diff, tree and zero-edit exceptions leave every omitted
 * self-test's live inputs unchanged (ADR-0024 D5); every other case fails closed to `full`.
 */
export function resolveToolingScope(
  root: string,
  role: 'kit' | 'product',
  fullTasks: string[],
  compatTasks: readonly string[] = productCompatToolingTasks,
): ResolvedToolingScope {
  if (role !== 'product') return fullScope('kit', fullTasks, 'Kit mode')
  if (process.env.GITHUB_ACTIONS !== 'true') return fullScope('product', fullTasks, 'outside CI')
  if (process.env.GITHUB_EVENT_NAME !== 'pull_request')
    return fullScope('product', fullTasks, `event ${process.env.GITHUB_EVENT_NAME || 'unset'}`)

  const exceptions = checkCompatExceptions(root)
  if (!exceptions.ok) return fullScope('product', fullTasks, exceptions.reason)

  let fullPath: string | undefined
  try {
    const pr = pullRequestCheckout(root)
    if (!pr) return fullScope('product', fullTasks, 'missing pull-request checkout')
    const diff = collectPullRequestDiff(root, pr)
    if (!diff.ok) return fullScope('product', fullTasks, diff.reason)
    fullPath = firstFullBarPath(
      root,
      diff.paths,
      diff.revisions,
      exceptions.exceptionsFile,
      exceptions.activeExceptions,
    )
  } catch {
    return fullScope('product', fullTasks, 'unverifiable pull-request checkout')
  }
  if (fullPath !== undefined) return fullScope('product', fullTasks, `full-bar path: ${fullPath}`)

  const available = new Set(fullTasks)
  if (compatTasks.length === 0 || !compatTasks.every((task) => available.has(task)))
    return fullScope('product', fullTasks, 'recipe lacks product-compat inventory')

  return {
    scope: 'product-compat',
    tasks: [...compatTasks],
    count: toolingShardCount('product', 'product-compat'),
    reason: 'Product PR compatibility scope',
  }
}

export function toolingPlanFields(selected: ResolvedToolingScope) {
  return {
    toolingScope: selected.scope,
    toolingTasks: selected.tasks,
    toolingShards: toolingPlan(selected.tasks, selected.count),
  }
}
