import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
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

function readStrictJsonObject(path: string): Record<string, unknown> | undefined {
  if (!lstatSync(path).isFile()) return undefined
  const value: unknown = JSON.parse(readFileSync(path, 'utf8'))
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

type ExceptionsCheck = { ok: true; exceptionsFile: string } | { ok: false; reason: string }

function resolveExceptionsFile(root: string): ExceptionsCheck {
  try {
    const zones = readStrictJsonObject(join(root, 'config/kit/zero-edit-zones.json'))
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

/**
 * Verifies that any carried unchanged zero-edit exceptions file is strict JSON whose declared
 * exception paths stay inside `productCompatToolConfigFiles` (`biome.json`, `knip.ts`,
 * `turbo.jsonc`). No wall-clock checks run here so plan, shard, and join stay deterministic;
 * `Root core` `zero-edit` remains the sole authoritative validator of expiry, 90-day history
 * caps, and metadata, and edits to those config files always retain `full`.
 */
function checkCarriedCompatExceptions(root: string): ExceptionsCheck {
  const resolved = resolveExceptionsFile(root)
  if (!resolved.ok) return resolved
  const fullPath = join(root, resolved.exceptionsFile)
  if (!existsSync(fullPath)) return resolved
  try {
    const doc = readStrictJsonObject(fullPath)
    if (doc?.version !== 1 || !Array.isArray(doc.exceptions))
      return { ok: false, reason: 'invalid zero-edit exceptions file' }
    const seen = new Set<string>()
    for (const raw of doc.exceptions as unknown[]) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !('path' in raw))
        return { ok: false, reason: 'invalid zero-edit exception entry' }
      const entryPath = raw.path
      if (!isRelativePath(entryPath))
        return { ok: false, reason: 'invalid zero-edit exception path' }
      if (seen.has(entryPath))
        return { ok: false, reason: `duplicate zero-edit exception: ${entryPath}` }
      if (!compatConfigFiles.has(entryPath))
        return { ok: false, reason: `zero-edit exception outside compat scope: ${entryPath}` }
      seen.add(entryPath)
    }
  } catch {
    return { ok: false, reason: 'unreadable zero-edit exceptions file' }
  }
  return resolved
}

function firstFullBarPath(
  root: string,
  paths: string[],
  revisions: readonly string[],
  exceptionsFile: string,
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

  const exceptions = checkCarriedCompatExceptions(root)
  if (!exceptions.ok) return fullScope('product', fullTasks, exceptions.reason)

  let fullPath: string | undefined
  try {
    const pr = pullRequestCheckout(root)
    if (!pr) return fullScope('product', fullTasks, 'missing pull-request checkout')
    const diff = collectPullRequestDiff(root, pr)
    if (!diff.ok) return fullScope('product', fullTasks, diff.reason)
    fullPath = firstFullBarPath(root, diff.paths, diff.revisions, exceptions.exceptionsFile)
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
