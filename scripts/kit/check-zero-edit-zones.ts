#!/usr/bin/env bun
import { isUtf8 } from 'node:buffer'
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import type * as KitAppPolicy from './lib/kit-apps'
import type { KitRoster } from './lib/kit-apps'
import type * as KitOnlyPolicy from './lib/kit-only-check.ts'
import {
  assertChildPath,
  assertEntryPath,
  assertGitEnv,
  checkedEnvPath,
  defaultLogicalRoot,
  physicalPath,
  resolveLogicalPath,
  resolveTool,
  validEnvPath,
} from './lib/physical-path'
import type * as DependabotRenderer from './lib/product-dependabot'

/**
 * Fail if a Product diverges from its inherited Kit tip on protected paths without
 * a valid, non-expired exception (ADR-0009). The base is the inheritance marker's
 * upstreamCommit, never upstream/main. The checker does not auto-fetch.
 */
type Zones = {
  version: number
  protected_prefixes: string[]
  protected_files: string[]
  tool_mandated_paths?: string[]
  namespaced_trees?: string[]
  kit_namespace?: string
  product_namespace?: string
  workflow_dir?: string
  workflow_product_prefix?: string
  exception_expiry?: { max_days: number; effective_from: string }
  inheritance_file?: string
  kit_origin_allowlist?: string[]
  exceptions_file?: string
  exceptions_example?: string
  design_overrides?: { patterns?: { id: string }[] }
}

type ExceptionEntry = {
  path: string
  reason: string
  owner: string
  expires: string
  ticket: string
  alternatives_considered: unknown[]
  why_not_alternative: string
}
type ExceptionsDoc = { version: number; exceptions: ExceptionEntry[] }
type ValidatedException = ExceptionEntry & { expired: boolean }

const checkerDir = import.meta.dirname
try {
  physicalPath('.')
} catch (error) {
  die(`cannot resolve cwd: ${errorMessage(error)}`)
}
checked(assertEntryPath)
const rootOverride = checkedEnvPath('ZERO_EDIT_ROOT', process.env.ZERO_EDIT_ROOT, die)
const root = enterRoot(rootOverride)

const canonicalZonesFile = 'config/kit/zero-edit-zones.json'
const zonesFile =
  checkedEnvPath('ZERO_EDIT_ZONES_FILE', process.env.ZERO_EDIT_ZONES_FILE, die) ||
  canonicalZonesFile
let zonesIsFile = false
try {
  zonesIsFile = statSync(zonesFile).isFile()
} catch {
  // Like Bash's -f, an unstatable path is not a file.
}
if (!zonesIsFile) die(`missing ${zonesFile}`)
// The Bash checker entered relative roots but could not use them with createRequire.
if (rootOverride && !isAbsolute(rootOverride)) {
  die(`cannot use relative ZERO_EDIT_ROOT: ${rootOverride}`)
}

const modeEnv = process.env.ZERO_EDIT_MODE || ''
const sentinelValue = process.env.ZERO_EDIT_HARNESS_SENTINEL
const sentinel =
  (modeEnv ? checkedEnvPath('ZERO_EDIT_HARNESS_SENTINEL', sentinelValue, die) : sentinelValue) || ''
const preflightArg = process.argv[2] || ''
// Preserve the environment seen by Git children and the verified renderer.
Object.assign(process.env, {
  ROOT: root,
  PWD: root,
  ZONES_FILE: zonesFile,
  CHECKER_DIR: checkerDir,
  ZERO_EDIT_MODE: modeEnv,
  ZERO_EDIT_HARNESS_SENTINEL: sentinel,
  ZERO_EDIT_DEPENDABOT_PREFLIGHT: preflightArg,
})

const zonesPath = confirmZonesPath(zonesFile)
const require = createRequire(join(root, 'package.json'))

function kitAppPolicy(): typeof KitAppPolicy {
  return require(join(checkerDir, 'lib/kit-apps.ts')) as typeof KitAppPolicy
}

function readRoster(policy: typeof KitAppPolicy, path: string, bytes: Buffer = readFileSync(path)) {
  return policy.parseKitRoster(utf8(bytes, path), path)
}

function checked<T>(read: () => T): T {
  try {
    return read()
  } catch (error) {
    die(errorMessage(error))
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function die(msg: string): never {
  console.error(`check-zero-edit-zones: ${msg}`)
  process.exit(1)
}

function enterRoot(override: string | undefined): string {
  try {
    const target = override ? resolveLogicalPath(override) : defaultLogicalRoot(checkerDir)
    process.chdir(target)
    const physical = physicalPath('.')
    // Bash's cd was logical, but its Node child passed the original absolute root to Git.
    if (
      override &&
      isAbsolute(override) &&
      override !== target &&
      physicalPath(override) !== physical
    ) {
      throw new Error('ambiguous ZERO_EDIT_ROOT: logical cd and Git select different directories')
    }
    return target
  } catch (error) {
    die(`cannot enter ${override || 'default root'}: ${errorMessage(error)}`)
  }
}

function confirmZonesPath(file: string): string {
  const path = resolve(root, file)
  const literal = isAbsolute(file) ? file : `${root.replace(/\/$/, '')}/${file}`
  if (literal === path) return path
  // Bash checked -f literally, then its Node child read the lexically resolved path.
  try {
    if (physicalPath(file) !== physicalPath(path)) {
      throw new Error('literal and lexical paths select different files')
    }
  } catch (error) {
    die(`ambiguous ZERO_EDIT_ZONES_FILE ${file}: ${errorMessage(error)}`)
  }
  return path
}

function utf8(bytes: Buffer, label: string): string {
  if (!isUtf8(bytes)) die(`non-UTF-8 data in ${label}`)
  return bytes.toString('utf8')
}

function checkPolicyPath(value: unknown, label: string): void {
  if (typeof value !== 'string') return
  if (/[\uD800-\uDFFF]/u.test(value)) die(`non-UTF-8 path in ${label}`)
  if (value.includes('\0')) die(`NUL in path in ${label}`)
}

function selectGit(): string {
  return checked(() => {
    assertGitEnv()
    const selected = resolveTool('git')
    if (!selected) die('git not found')
    assertChildPath()
    return selected
  })
}

function loadJson<T>(path: string, label: string): T | null {
  if (!existsSync(path)) return null
  try {
    return JSON.parse(utf8(readFileSync(path), `${label} JSON (${path})`)) as T
  } catch (error) {
    die(`invalid JSON (${label}): ${path}: ${errorMessage(error)}`)
  }
}

function gitOutput(args: string[], allowFail = false): Buffer {
  try {
    return execFileSync(gitTool, args, { cwd: root })
  } catch (error) {
    if (allowFail) return Buffer.alloc(0)
    const stderr = error instanceof Error && 'stderr' in error ? error.stderr : undefined
    die(`git ${args.join(' ')} failed:\n${stderr?.toString() || errorMessage(error)}`)
  }
}

function git(args: string[], { allowFail = false } = {}): string {
  return gitOutput(args, allowFail).toString('utf8').trim()
}

// A Latin-1 key is a reversible one-code-unit-per-byte encoding, not path text.
// Decode only for display: different Git paths can render as the same UTF-8 string.
function gitPaths(args: string[]): string[] {
  return gitOutput(args).toString('latin1').split('\0').filter(Boolean)
}

function displayPath(key: string): string {
  return Buffer.byteLength(key) === key.length ? key : Buffer.from(key, 'latin1').toString('utf8')
}

function pathKey(path: unknown): string | undefined {
  if (typeof path !== 'string') return undefined
  if (Buffer.byteLength(path) === path.length) return path
  const bytes = Buffer.from(path)
  return bytes.toString('utf8') === path ? bytes.toString('latin1') : undefined
}

function gitSucceeds(args: string[]): boolean {
  try {
    execFileSync(gitTool, args, { cwd: root, stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

// Local on purpose: importing resolve-tree-identity.ts would run that file before preflight
// proves it matches the inherited baseline.
const githubOrigin =
  /^(?:https:\/\/github\.com\/|ssh:\/\/(?:git@)?github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?$/

function normalizeOriginUrl(url: string): string {
  const raw = (url || '').trim()
  if (!raw) return ''
  const stripped = raw.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/]*@/i, '$1')
  return (
    githubOrigin.exec(raw)?.[1] ??
    githubOrigin.exec(stripped)?.[1] ??
    stripped.replace(/\.git$/, '')
  )
}

function listTrackedUnder(prefix: string): string[] {
  checkPolicyPath(prefix, 'zones inventory')
  return gitPaths(['ls-files', '-z', '--', prefix])
}

/**
 * Walk working tree dirs for unclassified paths under namespaced trees (tracked only).
 * ADR-0009 D1 amendment (Roxabi/roxabi-boilerplate-cf#259): a path an external tool fixes outside the namespaces is
 * classified only when listed exactly in tool_mandated_paths — never by protected_files alone,
 * never by directory or basename.
 */
function inventoryUnclassified(zones: Zones): string[] {
  const trees = zones.namespaced_trees || ['config', 'scripts', 'docs']
  const kitNs = pathKey(zones.kit_namespace || 'kit')
  const prodNs = pathKey(zones.product_namespace || 'product')
  const listed = new Set((zones.tool_mandated_paths || []).map(pathKey))
  const bad = []
  for (const tree of trees) {
    const files = listTrackedUnder(`${tree}/`)
    for (const f of files) {
      if (listed.has(f)) continue
      const ns = f.split('/')[1]
      if (ns === undefined || (ns !== kitNs && ns !== prodNs)) bad.push(f)
    }
  }
  return bad
}

/** Tracked workflows must be product-prefixed or listed in protected_files (ADR-0009 D3, D6). */
function inventoryUnclassifiedWorkflows(zones: Zones): string[] {
  const dir = zones.workflow_dir || '.github/workflows'
  const prefix = pathKey(String(zones.workflow_product_prefix || 'product-'))
  const listed = new Set(zones.protected_files.map(pathKey))
  const bad = []
  for (const f of listTrackedUnder(dir)) {
    if (prefix !== undefined && basename(f).startsWith(prefix)) continue
    if (!listed.has(f)) bad.push(f)
  }
  return bad
}

const zones = loadJson<Zones>(zonesPath, 'zones')
if (zones?.version !== 1) die(`zones config must have version: 1 (${zonesPath})`)
if (!(Array.isArray(zones.protected_prefixes) && Array.isArray(zones.protected_files))) {
  die('zones must define protected_prefixes and protected_files arrays')
}
if (zones.protected_prefixes.some((prefix) => typeof prefix !== 'string')) {
  die('zones protected_prefixes entries must be strings')
}
for (const [field, paths] of [
  ['protected_prefixes', zones.protected_prefixes],
  ['protected_files', zones.protected_files],
] as const) {
  for (const path of paths) checkPolicyPath(path, `zones ${field}`)
}
// A tool-mandated path is kit-owned: it must also be dual-edit protected, or the inventory
// would classify a file every product could rewrite (ADR-0009 D1 amendment).
if (zones.tool_mandated_paths !== undefined && !Array.isArray(zones.tool_mandated_paths)) {
  die('zones tool_mandated_paths must be an array')
}
for (const p of zones.tool_mandated_paths || []) {
  if (!zones.protected_files.includes(p)) {
    die(`tool_mandated_paths entry not in protected_files: ${p}`)
  }
}

// Exceptions are time-boxed from the day their expiry was granted, not from a date the product picks
// (ADR-0009 D4 threat model). The cap is kit-owned config: absent/malformed is a config error, never "no cap".
const expiryCap = zones.exception_expiry
if (
  !(expiryCap && Number.isInteger(expiryCap.max_days)) ||
  expiryCap.max_days < 1 ||
  !/^\d{4}-\d{2}-\d{2}$/.test(expiryCap.effective_from || '')
) {
  die('zones exception_expiry must be { max_days: <int ≥ 1>, effective_from: "YYYY-MM-DD" }')
}

const inheritanceFile = zones.inheritance_file || 'config/product/inheritance.json'
checkPolicyPath(inheritanceFile, 'zones inheritance_file')
const inheritancePath = join(root, inheritanceFile)
const allowlist = new Set(zones.kit_origin_allowlist || [])

const gitTool = selectGit()
const originBytes = gitOutput(['remote', 'get-url', 'origin'], true)
const ghRepoEnv = process.env.GITHUB_REPOSITORY || ''
if (!(modeEnv || validEnvPath('GITHUB_REPOSITORY', ghRepoEnv))) {
  die('non-UTF-8 repository identity in GITHUB_REPOSITORY')
}
const ghRepo = ghRepoEnv.trim()
const originUrl = modeEnv || ghRepo ? originBytes.toString('utf8') : utf8(originBytes, 'origin URL')
const identity = ghRepo || normalizeOriginUrl(originUrl)
const onAllowlist = identity !== '' && allowlist.has(identity)

const inheritanceDoc = loadJson<{ upstreamCommit?: unknown }>(inheritancePath, 'inheritance')
const upstreamCommit = inheritanceDoc?.upstreamCommit
const hasInheritance = Boolean(upstreamCommit)

// Mode resolution (ADR-0009 D5)
let mode: string
const harnessOk = modeEnv && sentinel && existsSync(sentinel)

if (modeEnv) {
  if (!harnessOk) {
    die(
      `ZERO_EDIT_MODE is set but ZERO_EDIT_HARNESS_SENTINEL is missing/unusable — forbidden on normal lefthook/CI (ADR-0009 D5)`,
    )
  }
  mode = modeEnv
} else if (hasInheritance) {
  if (onAllowlist) {
    die(
      `inheritance marker present on kit-allowlisted origin "${identity}" — mirrors/kits must not carry product markers`,
    )
  }
  mode = 'product'
} else if (onAllowlist) {
  mode = 'kit'
} else {
  die(
    `cannot classify repo (no marker, origin/identity "${identity || '(empty)'}" not in kit_origin_allowlist).\n` +
      `  Product: add ${inheritanceFile} after merge upstream.\n` +
      `  Kit/mirror: add repo to config/kit/zero-edit-zones.json kit_origin_allowlist.`,
  )
}

console.log(`== check-zero-edit-zones: mode=${mode} identity=${identity || '(none)'} ==`)

if (mode === 'kit') {
  checked(() => {
    const policy = kitAppPolicy()
    readRoster(policy, zonesPath)
    if (policy.loadKitApps(root).omitted.length)
      die(`${policy.OMISSION_FILE}: a Kit tree cannot declare omitted Kit Apps`)
  })
}

// Inventory gate (ADR-0009 D1/D6) — always
const unclassified = inventoryUnclassified(zones)
if (unclassified.length) {
  console.error(
    'check-zero-edit-zones: unclassified paths under config|scripts|docs (need kit/ or product/):',
  )
  for (const f of unclassified.slice(0, 50)) console.error(`  UNCLASSIFIED ${displayPath(f)}`)
  if (unclassified.length > 50) console.error(`  … +${unclassified.length - 50} more`)
  die('inventory gate failed (ADR-0009 D1)')
}

const unclassifiedWorkflows = inventoryUnclassifiedWorkflows(zones)
if (unclassifiedWorkflows.length) {
  console.error(
    'check-zero-edit-zones: unclassified workflows under .github/workflows (name product-*.yml / product-*.yaml or add to protected_files):',
  )
  for (const f of unclassifiedWorkflows.slice(0, 50)) {
    console.error(`  UNCLASSIFIED WORKFLOW ${displayPath(f)}`)
  }
  if (unclassifiedWorkflows.length > 50) {
    console.error(`  … +${unclassifiedWorkflows.length - 50} more`)
  }
  die('workflow inventory gate failed (ADR-0009 D3, D6)')
}

const exceptionsRel = zones.exceptions_file || 'config/product/zero-edit-exceptions.json'
checkPolicyPath(exceptionsRel, 'zones exceptions_file')
const exceptionsPath = join(root, exceptionsRel)
const exceptionsDoc = loadJson<ExceptionsDoc>(exceptionsPath, 'exceptions')

const exceptionByPath = new Map<string, ValidatedException>()
const today = new Date()
today.setHours(0, 0, 0, 0)

function validateException(ex: ExceptionEntry, idx: number): ValidatedException {
  const req = [
    'path',
    'reason',
    'owner',
    'expires',
    'ticket',
    'alternatives_considered',
    'why_not_alternative',
  ] as const
  for (const k of req) {
    if (ex[k] === undefined || ex[k] === null || ex[k] === '') {
      die(`exception[${idx}] missing required field "${k}" in ${exceptionsPath}`)
    }
  }
  checkPolicyPath(ex.path, `exception[${idx}].path`)
  if (!Array.isArray(ex.alternatives_considered) || ex.alternatives_considered.length === 0) {
    die(`exception[${idx}] alternatives_considered must be a non-empty array`)
  }
  if (typeof ex.why_not_alternative !== 'string' || ex.why_not_alternative.trim().length < 10) {
    die(
      `exception[${idx}] why_not_alternative must explain (≥10 chars) why design overrides / product paths fail`,
    )
  }
  if (typeof ex.reason !== 'string' || ex.reason.trim().length < 10) {
    die(`exception[${idx}] reason too short`)
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ex.expires)) {
    die(`exception[${idx}] expires must be YYYY-MM-DD`)
  }
  const exp = new Date(`${ex.expires}T00:00:00`)
  if (Number.isNaN(exp.getTime())) die(`exception[${idx}] invalid expires date`)
  return { ...ex, expired: exp < today }
}

if (exceptionsDoc) {
  if (exceptionsDoc.version !== 1) die(`exceptions version must be 1 (${exceptionsPath})`)
  if (!Array.isArray(exceptionsDoc.exceptions)) die(`exceptions.exceptions must be an array`)
  exceptionsDoc.exceptions.forEach((ex, i) => {
    const v = validateException(ex, i)
    if (exceptionByPath.has(v.path)) die(`duplicate exception path: ${v.path}`)
    exceptionByPath.set(v.path, v)
  })
}

function matchesPrefix(key: string, { dir, prefix }: { dir: string; prefix: string }): boolean {
  return key === dir || key.startsWith(prefix)
}

// Like the App loader, Product policy code must load only after the Dependabot preflight.
function checkKitOnly(mode: 'kit' | 'product', baseRef?: string) {
  return checked(() => {
    const policy: typeof KitOnlyPolicy = require(join(checkerDir, 'lib/kit-only-check.ts'))
    return policy.assertKitOnly({
      root,
      git: gitTool,
      mode,
      zonesPath,
      canonicalZones: canonicalZonesFile,
      baseRef,
    })
  })
}

if (mode === 'kit') {
  checkKitOnly('kit')
  const expired = [...exceptionByPath.values()].filter((e) => e.expired)
  if (expired.length) {
    console.error(
      'check-zero-edit-zones: WARNING expired exceptions present (product cleanup when dual-mission):',
    )
    for (const e of expired) {
      console.error(`  - ${e.path} expired ${e.expires} ticket=${e.ticket}`)
    }
  }
  console.log('check-zero-edit-zones: OK (kit mode — config valid, no upstream diff)')
  if (zones.design_overrides?.patterns?.length) {
    console.log(
      `  design_overrides: ${zones.design_overrides.patterns.map((p) => p.id).join(', ')}`,
    )
  }
  process.exit(0)
}

if (mode !== 'product') {
  die(`unknown mode "${mode}" (use kit|product)`)
}

// Resolve base (ADR-0009 D4 / Roxabi/roxabi-boilerplate-cf#107) — inheritance.json only; never upstream/main
if (!hasInheritance) {
  die(`product mode requires ${inheritanceFile} with upstreamCommit (full SHA)`)
}
const baseRef = String(upstreamCommit).trim()
if (!/^[0-9a-f]{40}$/i.test(baseRef)) {
  die(`${inheritanceFile}: upstreamCommit must be a full 40-char SHA`)
}

if ((process.env.ZERO_EDIT_BASE_REF || '').trim()) {
  die(
    'ZERO_EDIT_BASE_REF is removed (Roxabi/roxabi-boilerplate-cf#107) — use config/product/inheritance.json only',
  )
}

if (!gitSucceeds(['rev-parse', '--verify', `${baseRef}^{commit}`])) {
  die(
    `base commit ${baseRef} not in local history (from ${inheritanceFile}).\n` +
      `  Deepen checkout / re-merge upstream — checker never auto-fetches.`,
  )
}

if (!gitSucceeds(['merge-base', '--is-ancestor', baseRef, 'HEAD'])) {
  die(`base ${baseRef} is not an ancestor of HEAD — marker must be an inherited tip`)
}

// Base lineage (ADR-0009 D4 threat model). The base must be an inherited kit/mirror tip, never a commit
// the product authored: any base that hides a kit-path edit has to contain that edit, so it has to be a
// product commit, and every product commit descends from the commit that introduced the marker.
// This also closes the delete-and-re-add launder: the commit that deleted the marker descends from its
// first introduction, so pinning the marker to it is refused here without a separate deletion rule.
// A shallow clone truncates the ancestry this reads (its boundary commit looks like an introduction),
// so it fails closed — the documented CI checkout is fetch-depth 0.
if (git(['rev-parse', '--is-shallow-repository']) === 'true') {
  die(
    'shallow clone — cannot verify the inheritance marker lineage.\n' +
      '  Deepen the checkout (fetch-depth: 0 / git fetch --unshallow) — checker never auto-fetches.',
  )
}
const productAncestor = git([
  'log',
  '--full-history',
  '-m',
  '--no-renames',
  '--diff-filter=A',
  '-1',
  '--format=%H',
  baseRef,
  '--',
  inheritanceFile,
])
if (productAncestor) {
  die(
    `base ${baseRef} descends from ${productAncestor}, which introduced ${inheritanceFile} — ` +
      `the marker must point at an inherited kit/mirror tip, not at a product commit.\n` +
      `  Re-pin it to the upstream tip you merged (e.g. git rev-parse upstream/main) — never to a commit of this repo.`,
  )
}

// Expiry cap: only an expiry granted or extended on/after effective_from is capped; earlier ones are
// grandfathered until they expire. The grant day is the author date of the first-parent commit that
// last extended the entry's expiry (a shortening keeps the old grant day), or today when uncommitted.
function isoDay(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}
function dayNumber(iso: string): number {
  const [y, m, d] = iso.split('-').map(Number)
  return Date.UTC(y, m - 1, d) / 86400000
}
function exceptionExpiriesAt(rev: string): Map<string, string> | null {
  let bytes: Buffer
  try {
    bytes = execFileSync(gitTool, ['show', `${rev}:${exceptionsRel}`], {
      cwd: root,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch {
    return new Map() // file absent at this revision
  }
  if (!isUtf8(bytes)) return null // undecodable revision: keeps the previous state
  let doc: { exceptions?: ExceptionEntry[] } | null
  try {
    doc = JSON.parse(bytes.toString('utf8'))
  } catch {
    return null // unparsable revision: keeps the previous state
  }
  const out = new Map<string, string>()
  for (const ex of Array.isArray(doc?.exceptions) ? doc.exceptions : []) {
    if (typeof ex?.path === 'string' && typeof ex?.expires === 'string')
      out.set(ex.path, ex.expires)
  }
  return out
}
type ExceptionGrant = { expires: string; day: string }

function applyExceptionExpiries(
  granted: Map<string, ExceptionGrant>,
  at: Map<string, string>,
  authored: string,
) {
  for (const known of granted.keys()) {
    if (!at.has(known)) granted.delete(known)
  }
  for (const [p, expires] of at) {
    const prev = granted.get(p)
    if (!prev || expires > prev.expires) granted.set(p, { expires, day: authored.slice(0, 10) })
    else if (expires < prev.expires) granted.set(p, { expires, day: prev.day })
  }
}

function exceptionGrantDates() {
  const granted = new Map<string, ExceptionGrant>()
  const revs = git([
    'log',
    '--first-parent',
    '--reverse',
    '--format=%H%x09%aI',
    '--',
    exceptionsRel,
  ])
    .split('\n')
    .filter(Boolean)
  for (const line of revs) {
    const [rev, authored] = line.split('\t')
    const at = exceptionExpiriesAt(rev)
    if (at === null) continue
    applyExceptionExpiries(granted, at, authored)
  }
  return granted
}

function exceptionsOverCap(cap: NonNullable<Zones['exception_expiry']>) {
  if (exceptionByPath.size === 0) return []
  const granted = exceptionGrantDates()
  const todayIso = isoDay(today)
  const over = []
  for (const [p, ex] of exceptionByPath) {
    const prev = granted.get(p)
    const day =
      prev && (prev.expires === ex.expires || ex.expires < prev.expires) ? prev.day : todayIso
    if (day < cap.effective_from) continue
    const limit = dayNumber(day) + cap.max_days
    if (dayNumber(ex.expires) > limit) over.push({ path: p, expires: ex.expires, day })
  }
  return over
}
const overCap = exceptionsOverCap(expiryCap)
const protectedPaths = [...zones.protected_prefixes, ...zones.protected_files]
const changed = new Set([
  ...gitPaths([
    'diff',
    '--no-renames',
    '--name-only',
    '-z',
    baseRef,
    'HEAD',
    '--',
    ...protectedPaths,
  ]),
  ...gitPaths(['diff', '--no-renames', '--name-only', '-z', 'HEAD', '--', ...protectedPaths]),
  ...gitPaths(['diff', '--no-renames', '--cached', '--name-only', '-z', '--', ...protectedPaths]),
  ...gitPaths(['ls-files', '--others', '--exclude-standard', '-z', '--', ...protectedPaths]),
])
const violations = []
const expiredHits: ValidatedException[] = []
const covered: ValidatedException[] = []
const dependabotPath = '.github/dependabot.yml'
// This fixed tool path is checked independently of the untrusted zones pathspecs:
// an exception on zones must not suppress the canonical configuration rule.
const dependabotChanged = [
  ['diff', '--no-renames', '--name-only', '-z', baseRef, 'HEAD'],
  ['diff', '--no-renames', '--name-only', '-z', 'HEAD'],
  ['diff', '--no-renames', '--cached', '--name-only', '-z'],
  ['ls-files', '--others', '--exclude-standard', '-z'],
].some((args) => gitPaths([...args, '--', `:(literal)${dependabotPath}`]).length > 0)
if (dependabotChanged) changed.add(dependabotPath)
const dependabotPreflight = preflightArg === '--product-dependabot-preflight'
const alternateDependabot = '.github/dependabot.yaml'
let alternateExists = false
try {
  lstatSync(join(root, alternateDependabot))
  alternateExists = true
} catch (error) {
  if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
    die(`cannot inspect ${alternateDependabot}: ${errorMessage(error)}`)
  }
}
if (alternateExists || gitPaths(['ls-files', '-z', '--', alternateDependabot]).length) {
  die(`${alternateDependabot} is forbidden in Product; use the canonical .github/dependabot.yml`)
}
if (dependabotChanged || dependabotPreflight) {
  const renderer = join(checkerDir, 'lib/product-dependabot.ts')
  const loader = join(checkerDir, 'lib/kit-apps.ts')
  // Bun's own resolver, with the exact specifiers of the inherited sources: the module verified
  // below is the module Bun loads, never a sibling another extension would select.
  const imported = (specifier: string, from: string) => () =>
    Bun.resolveSync(specifier, dirname(from))
  const helper = (name: string, from = loader) =>
    [`scripts/kit/lib/${name}`, join(checkerDir, 'lib', name), imported(`./${name}`, from)] as const
  for (const [path, actual, resolveImport] of [
    [canonicalZonesFile, zonesPath],
    [canonicalZonesFile, join(root, canonicalZonesFile)],
    ['scripts/kit/lib/product-dependabot.ts', renderer],
    ['scripts/kit/lib/kit-apps.ts', loader, imported('./kit-apps.ts', renderer)],
    helper('checkout-ls-files.ts'),
    helper('checkout-integrity.ts', join(checkerDir, 'lib/checkout-ls-files.ts')),
    helper('kit-only-check.ts'),
    helper('kit-only.ts', join(checkerDir, 'lib/kit-only-check.ts')),
    [
      'scripts/kit/resolve-tree-identity.ts',
      join(checkerDir, 'resolve-tree-identity.ts'),
      imported('../resolve-tree-identity.ts', loader),
    ],
    helper('jsonc-strict.ts'),
  ] as const) {
    try {
      if (!lstatSync(actual).isFile()) throw new Error('not a regular file')
      if (resolveImport && physicalPath(actual) !== physicalPath(resolveImport()))
        throw new Error('module import does not resolve to the inherited path')
      const inherited = execFileSync(gitTool, ['show', `${baseRef}:${path}`], {
        cwd: root,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      if (!readFileSync(actual).equals(inherited))
        throw new Error('differs from inherited baseline')
      if (
        gitPaths(['diff', '--no-renames', '--name-only', '-z', baseRef, 'HEAD', '--', path])
          .length ||
        gitPaths(['diff', '--no-renames', '--name-only', '-z', 'HEAD', '--', path]).length ||
        gitPaths(['diff', '--no-renames', '--cached', '--name-only', '-z', '--', path]).length
      ) {
        throw new Error('index, history or working tree differs from inherited baseline')
      }
    } catch (error) {
      die(`untrusted Product Dependabot policy ${path}: ${errorMessage(error)}`)
    }
  }
}
/** The committed declaration's Apps under the loader's own D2 rules; undefined when it breaks them. */
function committedApps(text: string, roster: KitRoster): string | undefined {
  try {
    return JSON.stringify(appPolicy.parseOmissionDeclaration(text, roster))
  } catch {
    return undefined
  }
}

/**
 * Only the committed declaration authorizes the committed deletions (ADR-0027 D3). Blob ids, not
 * `git diff`: skip-worktree and assume-unchanged flags hide nothing here. HEAD and the index must
 * hold a regular file whose exact bytes pass the loader's own D2 parser and name the parsed
 * worktree Apps, so a local clean filter that maps an edited file back to the HEAD blob hides
 * nothing either.
 */
function declarationCommitted(file: string, roster: KitRoster, omitted: string[]): boolean {
  const entries = [git(['ls-tree', 'HEAD', '--', file]), git(['ls-files', '--stage', '--', file])]
  if (!entries.every((entry) => entry.startsWith('100'))) return false
  const blobs = [
    git(['rev-parse', '--verify', '--quiet', `HEAD:${file}`], { allowFail: true }),
    git(['rev-parse', '--verify', '--quiet', `:${file}`], { allowFail: true }),
    existsSync(join(root, file)) ? git(['hash-object', '--', file]) : '',
  ]
  if (!blobs[0] || blobs.some((blob) => blob !== blobs[0])) return false
  const bytes = gitOutput(['cat-file', 'blob', blobs[0]])
  return committedApps(utf8(bytes, `HEAD:${file}`), roster) === JSON.stringify(omitted)
}

const appPolicy = kitAppPolicy()
const roster = checked(() => readRoster(appPolicy, zonesPath))
const kitApps = checked(() => {
  const canonicalPath = join(root, canonicalZonesFile)
  const canonical = zonesPath === canonicalPath ? roster : readRoster(appPolicy, canonicalPath)
  const basePath = `${baseRef}:${canonicalZonesFile}`
  const inherited = readRoster(appPolicy, basePath, gitOutput(['show', basePath]))
  const expected = JSON.stringify(inherited.omittable)
  const versions = [roster, canonical]
  for (const rev of ['HEAD', '']) {
    const path = `${rev}:${canonicalZonesFile}`
    versions.push(readRoster(appPolicy, path, gitOutput(['show', path])))
  }
  if (versions.some(({ apps }) => JSON.stringify(apps) !== JSON.stringify(inherited.apps)))
    die(
      'Product Kit Apps must match the inherited roster; an exception never removes one (ADR-0027 D4)',
    )
  if (versions.some(({ omittable }) => JSON.stringify(omittable) !== expected))
    die('Product omittable_apps must match the inherited allowlist (ADR-0027 D2)')
  const apps = appPolicy.loadKitApps(root)
  if (apps.inheritedCommit && apps.inheritedCommit !== baseRef.toLowerCase())
    die(`${appPolicy.OMISSION_FILE}: omission must use the same inherited commit as zero-edit`)
  if (
    apps.omitted.length &&
    !declarationCommitted(appPolicy.OMISSION_FILE, inherited, apps.omitted)
  )
    die(
      `${appPolicy.OMISSION_FILE}: commit it; HEAD, the index and the worktree must hold one declaration`,
    )
  return apps
})

// The loader checked the index and worktree. A deleted path must be gone from HEAD too.
for (const app of kitApps.omitted) {
  const paths = gitPaths([
    '--literal-pathspecs',
    'ls-tree',
    '-z',
    '--name-only',
    'HEAD',
    '--',
    `apps/${app}`,
  ])
  if (paths.length) die(`${app}: declared omitted but present in HEAD: ${displayPath(paths[0])}`)
}

if (dependabotPreflight) {
  checked(() => {
    const { validateInheritedKitManifests } = require(
      join(checkerDir, 'lib/product-dependabot.ts'),
    ) as typeof DependabotRenderer
    validateInheritedKitManifests(root, zones, baseRef, kitApps)
  })
}
if (dependabotChanged && !dependabotPreflight) {
  try {
    for (const p of ['.github', dependabotPath]) {
      const stat = lstatSync(join(root, p))
      if (stat.isSymbolicLink() || (p === dependabotPath ? !stat.isFile() : !stat.isDirectory())) {
        throw new Error('noncanonical file')
      }
    }
    const indexEntry = git(['ls-files', '--stage', '--', dependabotPath])
    if (!/^100644 [0-9a-f]+ 0\t\.github\/dependabot\.yml$/.test(indexEntry)) {
      throw new Error('noncanonical index entry')
    }
    // The inherited renderer still launches Git by name.
    assertChildPath()
    // Resolve the renderer only after verifying the inherited bytes above.
    const { kitRegistryDependencyNames, productManifestDirectories, renderProductDependabot } =
      require(join(checkerDir, 'lib/product-dependabot.ts')) as typeof DependabotRenderer
    const expected = renderProductDependabot(
      productManifestDirectories(root, zones),
      kitRegistryDependencyNames(root, zones, baseRef, kitApps),
    )
    if (readFileSync(join(root, dependabotPath), 'utf8') !== expected) {
      throw new Error('content differs from canonical Product configuration')
    }
    const literalPath = `:(literal)${dependabotPath}`
    const revisions: [string[], string, string][] = [
      [
        ['--no-renames', '--name-only', '-z', baseRef, 'HEAD'],
        `HEAD:${dependabotPath}`,
        'committed',
      ],
      [['--cached', '--no-renames', '--name-only', '-z'], `:${dependabotPath}`, 'staged'],
    ]
    for (const [range, rev, label] of revisions) {
      if (!gitPaths(['diff', ...range, '--', literalPath]).length) continue
      const recorded = execFileSync(gitTool, ['show', rev], { cwd: root, encoding: 'utf8' })
      if (recorded !== expected) {
        throw new Error(`${label} content differs from canonical Product configuration`)
      }
    }
  } catch (error) {
    die(`invalid Product Dependabot configuration: ${errorMessage(error)}`)
  }
}

const kitOnlyGate = checkKitOnly('product', baseRef)
for (const path of kitOnlyGate.omitFromDiff) changed.delete(path)
const protectedFiles = new Set(zones.protected_files.map(pathKey))
const protectedPrefixes = zones.protected_prefixes.flatMap((path) => {
  const prefix = pathKey(path)
  if (prefix === undefined) return []
  return [{ dir: prefix.replace(/\/$/, ''), prefix }]
})
const ownedAppPaths = roster.apps.map(appPathKeys)
const omittedAppPaths = kitApps.omitted.map(appPathKeys)

function appPathKeys(app: string) {
  const prefix = Buffer.from(appPolicy.kitAppPrefix(app)).toString('latin1')
  return { dir: prefix.slice(0, -1), prefix }
}
const sorted = [...changed].map((key) => ({ key, text: displayPath(key) }))
sorted.sort((a, b) => (a.text < b.text ? -1 : a.text > b.text ? 1 : 0))
for (const { key, text } of sorted) {
  if (!(protectedFiles.has(key) || protectedPrefixes.some((p) => matchesPrefix(key, p)))) continue
  if (key.startsWith('apps/') && !ownedAppPaths.some((p) => matchesPrefix(key, p))) continue
  if (omittedAppPaths.some((p) => matchesPrefix(key, p))) continue

  const ex = pathKey(text) === key ? exceptionByPath.get(text) : undefined
  if (key === dependabotPath && !ex) continue
  if (!ex) {
    violations.push(text)
    continue
  }
  if (ex.expired) {
    expiredHits.push(ex)
    continue
  }
  covered.push(ex)
}

const stale = []
for (const [path, ex] of exceptionByPath) {
  const key = pathKey(path)
  if ((key === undefined || !changed.has(key)) && !ex.expired) stale.push(ex)
}

if (covered.length) {
  console.log('check-zero-edit-zones: allowed exceptions (active):')
  for (const ex of covered) {
    console.log(`  OK  ${ex.path}`)
    console.log(`      owner=${ex.owner} expires=${ex.expires} ticket=${ex.ticket}`)
  }
}

if (stale.length) {
  console.log('check-zero-edit-zones: stale exceptions (path no longer diverges — remove entry):')
  for (const ex of stale) {
    console.log(`  STALE ${ex.path} (expires ${ex.expires})`)
  }
}

let failed = false

if (expiredHits.length) {
  failed = true
  console.error(
    'check-zero-edit-zones: EXPIRED exceptions (renew with new justification or drop the kit patch):',
  )
  for (const ex of expiredHits) {
    console.error(`  EXPIRED ${ex.path} since ${ex.expires}`)
    console.error(`    ticket=${ex.ticket}`)
  }
}

if (overCap.length) {
  failed = true
  console.error(
    `check-zero-edit-zones: exceptions granted or extended on/after ${expiryCap.effective_from} may run at most ${expiryCap.max_days} days:`,
  )
  for (const o of overCap) {
    console.error(
      `  OVER CAP ${o.path} expires ${o.expires} (granted ${o.day}, max ${expiryCap.max_days} days)`,
    )
  }
  console.error(
    '  Shorten the expiry, or renew in a new commit (a renewal is capped from its own date).',
  )
}

if (violations.length) {
  failed = true
  console.error('check-zero-edit-zones: DIVERGED kit paths without exception:')
  for (const f of violations) {
    console.error(`  FORBIDDEN ${f}`)
  }
  console.error('')
  console.error('Fix options (prefer top):')
  console.error(
    `  1. Take the kit's file: git checkout ${baseRef} -- <path>; git rm a path the kit does not ship (e.g. .nvmrc)`,
  )
  console.error(
    '  2. Design override — CSS tokens / wrap @kit/ui in apps/<product>-web (see design_overrides)',
  )
  console.error('  3. Move logic to apps/<product>-* or config|docs|scripts/product/')
  console.error('  4. Contribute fix on kit parent, then merge upstream + refresh inheritance.json')
  console.error(`  5. Last resort: ${zones.exceptions_file} (from ${zones.exceptions_example})`)
}

if (kitOnlyGate.failures.length) {
  failed = true
  console.error('check-zero-edit-zones: Kit-only omission violated:')
  for (const failure of kitOnlyGate.failures) console.error(`  ${failure}`)
}
if (failed) {
  console.error('check-zero-edit-zones: FAILED')
  process.exit(1)
}

if (kitApps.omitted.length)
  console.log(`check-zero-edit-zones: allowed omitted Kit Apps: ${kitApps.omitted.join(', ')}`)

console.log(
  dependabotPreflight
    ? `check-zero-edit-zones: PREFLIGHT ONLY (Dependabot content not validated, base=${baseRef})`
    : `check-zero-edit-zones: OK (product mode, base=${baseRef}, source=${inheritanceFile}, diverged_covered=${covered.length})`,
)
process.exit(0)
