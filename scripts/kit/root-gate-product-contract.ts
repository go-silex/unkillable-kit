import { kitAppPrefix, parseKitRoster, ZONES_FILE } from './lib/kit-apps.ts'
import {
  committedPaths,
  keepsFullSelection,
  productAppLookup,
  productOwnedPath,
  pullRequestCheckout,
  readCommittedBlob,
} from './root-gate-ci-context'
import {
  productCompatToolConfigFiles,
  productCompatToolingTasks,
  productContractToolingTasks,
} from './root-gate-product-probes'

const defaultExceptionsFile = 'config/product/zero-edit-exceptions.json'
const productProbeBatchCount = 2
const compatConfigFiles: Record<string, true> = Object.fromEntries(
  productCompatToolConfigFiles.map((path) => [path, true]),
)
const fullBarProductFiles: Record<string, true> = {
  'config/product/inheritance.json': true,
  'config/product/coverage-order.txt': true,
  'config/product/coverage-partitions.txt': true,
  'config/product/coverage-file-weights.json': true,
  'config/product/lock-policy.json': true,
}

export type ProductContractScope = 'product-contract' | 'product-compat'

export type ProbeSelection = {
  scope: 'full' | ProductContractScope
  tasks: string[]
  count: number
  reason: string
}

type ResolvedProductContract = ProbeSelection & { scope: ProductContractScope }

/** Ineligible context: no tasks and no count. `root-gate.ts` refuses `scope === 'full'`. */
export type ProductContractSelection = { scope: 'full'; reason: string } | ResolvedProductContract

/**
 * Two batches, even index then odd index. A two-task difference appended to a list lands one
 * task in each batch, so both receipts change. No weights and no Kit packing.
 */
export function productProbeBatches(tasks: readonly string[]): string[][] {
  const even: string[] = []
  const odd: string[] = []
  for (const [index, task] of tasks.entries()) {
    if (index % 2 === 0) even.push(task)
    else odd.push(task)
  }
  return [even, odd]
}

function selected(
  scope: ProductContractScope,
  tasks: readonly string[],
  reason: string,
): ResolvedProductContract {
  return { scope, tasks: [...tasks], count: productProbeBatchCount, reason }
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
    if (!compatConfigFiles[entryPath])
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
 * and edits to root tool configs always retain the contract bar.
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
  const isProductApp = productAppLookup(root, revisions)
  const exceptionsPrefix = `${exceptionsFile}/`
  for (const path of paths) {
    if (
      path === exceptionsFile ||
      path.startsWith(exceptionsPrefix) ||
      fullBarProductFiles[path] ||
      /^apps\/[^/]+\/package\.json$/.test(path) ||
      /(?:^|\/)\.git(?:attributes|modules)$/.test(path)
    )
      return path
    if (!productOwnedPath(path, kitApps, isProductApp)) return path
  }
  return undefined
}

type PullRequestRevisions = {
  base: string
  baseParent: string
  checkout: string
  baseAdvanced: boolean
}

function collectPullRequestDiff(
  root: string,
  pr: PullRequestRevisions,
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

function selectPullRequest(root: string): ResolvedProductContract {
  let fullPath: string | undefined
  try {
    const pr = pullRequestCheckout(root)
    if (!pr) {
      return selected(
        'product-contract',
        productContractToolingTasks,
        'missing pull-request checkout',
      )
    }
    const policy = readCommittedCompatPolicy(root, pr.checkout)
    if (!policy.ok) return selected('product-contract', productContractToolingTasks, policy.reason)
    const diff = collectPullRequestDiff(root, pr)
    if (!diff.ok) return selected('product-contract', productContractToolingTasks, diff.reason)
    fullPath = firstFullBarPath(
      root,
      diff.paths,
      diff.revisions,
      policy.exceptionsFile,
      policy.kitApps,
    )
  } catch {
    return selected(
      'product-contract',
      productContractToolingTasks,
      'unverifiable pull-request checkout',
    )
  }
  if (fullPath !== undefined)
    return selected('product-contract', productContractToolingTasks, `full-bar path: ${fullPath}`)
  return selected('product-compat', productCompatToolingTasks, 'Product PR compatibility scope')
}

/**
 * Hosted Product contract for an event `ci.yml` declares. A non-hosted run and an undeclared
 * event return `{ scope: 'full', reason }` with no task list; `root-gate.ts` refuses that.
 * The tree role is decided there. An eligible pull request narrows to `product-compat`; every
 * other admitted event, and any pull request whose diff, tree, or zero-edit exceptions are not
 * eligible, keeps `product-contract` (ADR-0024 D5).
 */
export function resolveProductContract(root: string): ProductContractSelection {
  if (process.env.GITHUB_ACTIONS !== 'true') return { scope: 'full', reason: 'outside CI' }
  if (process.env.GITHUB_EVENT_NAME !== 'pull_request') {
    const reason = `event ${process.env.GITHUB_EVENT_NAME || 'unset'}`
    if (!hostedBranchEvent()) return { scope: 'full', reason }
    return selected('product-contract', productContractToolingTasks, reason)
  }
  return selectPullRequest(root)
}
