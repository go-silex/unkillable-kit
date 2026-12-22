import { kitAppPrefix, parseKitRoster, ZONES_FILE } from './lib/kit-apps.ts'
import { type ToolingScope, toolingShardCount } from './lib/tooling-shards.ts'
import {
  committedPaths,
  hasAppManifestAt,
  keepsFullSelection,
  productOwnedPath,
  pullRequestCheckout,
  readCommittedBlob,
} from './root-gate-ci-context'
import {
  productCompatToolConfigFiles,
  productCompatToolingTasks,
  productContractToolingTasks,
} from './root-gate-product-probes'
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

function contractScope(reason: string): ResolvedToolingScope {
  return {
    scope: 'product-contract',
    tasks: [...productContractToolingTasks],
    count: toolingShardCount('product', 'product-contract'),
    reason,
  }
}

/** Events of `ci.yml` other than a pull request. The outer proof runs a push without a ref. */
function hostedBranchEvent(): boolean {
  const { GITHUB_EVENT_NAME: event, GITHUB_REF: ref } = process.env
  return (
    event === 'workflow_dispatch' ||
    (event === 'push' && (ref === 'refs/heads/main' || ref === 'refs/heads/staging'))
  )
}

function parseStrictJsonObject(text: string): Record<string, unknown> | undefined {
  const value: unknown = JSON.parse(text)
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

type CommittedPolicyCheck =
  { ok: true; exceptionsFile: string; kitApps: Set<string> } | { ok: false; reason: string }

function validateCarriedExceptionsBlob(blob: string): string | undefined {
  let doc: Record<string, unknown> | undefined
  try {
    doc = parseStrictJsonObject(blob)
  } catch {
    return 'unreadable zero-edit exceptions file'
  }
  if (doc?.version !== 1 || !Array.isArray(doc.exceptions))
    return 'invalid zero-edit exceptions file'
  const seen = new Set<string>()
  for (const raw of doc.exceptions as unknown[]) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !('path' in raw))
      return 'invalid zero-edit exception entry'
    const entryPath = raw.path
    if (!isRelativePath(entryPath)) return 'invalid zero-edit exception path'
    if (seen.has(entryPath)) return `duplicate zero-edit exception: ${entryPath}`
    if (!compatConfigFiles.has(entryPath))
      return `zero-edit exception outside compat scope: ${entryPath}`
    seen.add(entryPath)
  }
  return undefined
}

/**
 * Reads `zero-edit-zones.json`, its Kit App roster, and any carried `zero-edit-exceptions.json`
 * strictly from the verified immutable Git commit `revision` (never the working tree). No
 * wall-clock checks run here so plan, shard, and join stay identical across jobs; `Root core`
 * `zero-edit` remains the sole authoritative validator of expiry, history caps, and metadata,
 * and edits to root tool configs always retain `full`.
 */
function readCommittedCompatPolicy(root: string, revision: string): CommittedPolicyCheck {
  const zonesBlob = readCommittedBlob(root, revision, ZONES_FILE)
  if (typeof zonesBlob !== 'string') return { ok: false, reason: 'invalid zero-edit zones' }
  let zones: Record<string, unknown> | undefined
  let kitApps: Set<string>
  try {
    zones = parseStrictJsonObject(zonesBlob)
    kitApps = new Set(parseKitRoster(zonesBlob, ZONES_FILE).apps.map(kitAppPrefix))
  } catch {
    return { ok: false, reason: 'unreadable zero-edit zones' }
  }
  if (!zones) return { ok: false, reason: 'invalid zero-edit zones' }
  const exceptionsFile =
    zones.exceptions_file === undefined ? defaultExceptionsFile : zones.exceptions_file
  if (!isRelativePath(exceptionsFile))
    return { ok: false, reason: 'invalid zero-edit exceptions path' }

  const exceptionsBlob = readCommittedBlob(root, revision, exceptionsFile)
  if (exceptionsBlob === undefined) return { ok: true, exceptionsFile, kitApps }
  if (exceptionsBlob === null) return { ok: false, reason: 'invalid zero-edit exceptions file' }
  const error = validateCarriedExceptionsBlob(exceptionsBlob)
  if (error) return { ok: false, reason: error }
  return { ok: true, exceptionsFile, kitApps }
}

function firstFullBarPath(
  root: string,
  paths: string[],
  revisions: readonly string[],
  exceptionsFile: string,
  kitApps: Set<string>,
): string | undefined {
  const apps = new Map<string, boolean>()
  const isProductApp = (workspace: string) => {
    const cached = apps.get(workspace)
    if (cached !== undefined) return cached
    const owned = revisions.some((rev) => hasAppManifestAt(root, rev, workspace))
    apps.set(workspace, owned)
    return owned
  }
  const exceptionsPrefix = `${exceptionsFile}/`
  for (const path of paths) {
    if (
      path === exceptionsFile ||
      path.startsWith(exceptionsPrefix) ||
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
 * Kit mode, a local Product run and the outer proof run the whole recipe. Hosted Product CI runs
 * `product-contract`; it narrows to `product-compat` only on a verified pull request whose diff,
 * tree and zero-edit exceptions are eligible (ADR-0024 D5), so an unproven pull request keeps every
 * contract task, and an event that `ci.yml` does not declare keeps the whole recipe.
 */
export function resolveToolingScope(
  root: string,
  role: 'kit' | 'product',
  fullTasks: string[],
): ResolvedToolingScope {
  if (role !== 'product') return fullScope('kit', fullTasks, 'Kit mode')
  if (process.env.GITHUB_ACTIONS !== 'true') return fullScope('product', fullTasks, 'outside CI')
  if (process.env.GITHUB_EVENT_NAME !== 'pull_request') {
    const reason = `event ${process.env.GITHUB_EVENT_NAME || 'unset'}`
    return hostedBranchEvent() ? contractScope(reason) : fullScope('product', fullTasks, reason)
  }

  let fullPath: string | undefined
  try {
    const pr = pullRequestCheckout(root)
    if (!pr) return contractScope('missing pull-request checkout')
    const policy = readCommittedCompatPolicy(root, pr.checkout)
    if (!policy.ok) return contractScope(policy.reason)
    const diff = collectPullRequestDiff(root, pr)
    if (!diff.ok) return contractScope(diff.reason)
    fullPath = firstFullBarPath(
      root,
      diff.paths,
      diff.revisions,
      policy.exceptionsFile,
      policy.kitApps,
    )
  } catch {
    return contractScope('unverifiable pull-request checkout')
  }
  if (fullPath !== undefined) return contractScope(`full-bar path: ${fullPath}`)

  return {
    scope: 'product-compat',
    tasks: [...productCompatToolingTasks],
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
