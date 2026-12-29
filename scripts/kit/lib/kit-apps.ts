import { execFileSync } from 'node:child_process'
import { lstatSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { resolveTreeIdentity } from '../resolve-tree-identity.ts'
import { CheckoutGitError, checkoutListedPaths } from './checkout-ls-files.ts'
import { parsePackageManifest } from './jsonc-strict.ts'

/**
 * ADR-0027 D3: the only parser of the Kit App roster (`apps/<name>/` entries of
 * `protected_prefixes`, plus `omittable_apps`) and of the Product omission declaration.
 * Git and built-in modules only: every Root entrypoint runs it before an install.
 */

export const ZONES_FILE = 'config/kit/zero-edit-zones.json'
export const OMISSION_FILE = 'config/product/omitted-kit-apps.json'
const COVERAGE_ORDER_FILE = 'config/product/coverage-order.txt'
const PARTITIONS_FILE = 'config/product/coverage-partitions.txt'
export const EXAMPLE_API_APP = 'example-api'

export const PARTITION_COUNTS = { min: 2, max: 8 } as const
/** Partition line `apps/<name> <2-8>` (ADR-0023 D1); Coverage, loader and part advice share it. */
export function partitionShape(workspace: string, count: string): boolean {
  return (
    /^apps\/[A-Za-z0-9._-]+$/.test(workspace) &&
    !/\/\.{1,2}$/.test(workspace) &&
    new RegExp(`^[${PARTITION_COUNTS.min}-${PARTITION_COUNTS.max}]$`).test(count)
  )
}

const DEFAULT_EXCEPTIONS_FILE = 'config/product/zero-edit-exceptions.json'
const DEFAULT_INHERITANCE_FILE = 'config/product/inheritance.json'

/** Ignored content under these directories is neither counted nor removed (ADR-0027 D3). */
export const LEFTOVER_DIRECTORIES: ReadonlySet<string> = new Set([
  'node_modules',
  'dist',
  '.turbo',
  '.wrangler',
  'coverage',
])

/**
 * Sections read by lock-ranges and the typescript major pin. Peers are omitted
 * there: a peer spec is not the workspace range an inherit merge can desync,
 * nor the installed typescript pin.
 */
export const rangeSections = ['dependencies', 'devDependencies', 'optionalDependencies'] as const

export const dependencySections = [...rangeSections, 'peerDependencies'] as const

export class KitAppsError extends Error {
  override name = 'KitAppsError'
}

function refuse(message: string): never {
  throw new KitAppsError(message)
}

export type KitRoster = {
  /** Every Kit App, in `protected_prefixes` order: ownership consumers use this list. */
  apps: string[]
  /** `omittable_apps`: the Kit Apps a Product may omit. */
  omittable: string[]
}

export type KitApps = KitRoster & {
  /** Kit Apps the Product declared omitted; empty without a declaration. */
  omitted: string[]
  /** Kit Apps present in this tree: consumers of App-specific proofs use this list. */
  carried: string[]
  /** The inherited Kit commit, set when `omitted` is non-empty. */
  inheritedCommit?: string
  /** The files the omission was validated from: zones, declaration, inheritance marker. */
  inputs?: string[]
}

export const kitAppPrefix = (name: string) => `apps/${name}/`

/** True when `path` is the App directory itself or lies below it. */
export function isUnderKitApp(path: string, name: string): boolean {
  return path === `apps/${name}` || path.startsWith(kitAppPrefix(name))
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function decode(bytes: Uint8Array, label: string): string {
  try {
    return utf8.decode(bytes)
  } catch {
    return refuse(`invalid UTF-8 in ${label}`)
  }
}

// The one object guard of this module: JSON documents read here are validated field by field.
function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function rosterApps(zones: Record<string, unknown>, source: string): string[] {
  const prefixes = zones.protected_prefixes
  if (!Array.isArray(prefixes)) refuse(`${source} must define protected_prefixes`)
  const names: string[] = []
  for (const prefix of prefixes) {
    if (typeof prefix !== 'string') refuse(`${source} contains a non-string protected prefix`)
    const name = /^apps\/([^/]+)\/$/.exec(prefix)?.[1]
    if (name) names.push(name)
  }
  if (names.length === 0) refuse(`${source}: protected_prefixes names no apps/<name>/`)
  if (names.some((name) => /[\n\0\uD800-\uDFFF]/u.test(name)))
    refuse(`invalid path in ${source} protected_prefixes`)
  return names
}

function readZones(text: string, source: string): Record<string, unknown> {
  let zones: unknown
  try {
    zones = JSON.parse(text)
  } catch (error) {
    refuse(`invalid JSON in ${source}: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!isObject(zones)) refuse(`${source} must be a JSON object`)
  return zones
}

function zonesAt(root: string): Record<string, unknown> {
  return readZones(decode(readFileSync(join(root, ZONES_FILE)), ZONES_FILE), ZONES_FILE)
}

// Any other apps entry would stay protected while ownership consumers read that App as a
// Product App (Roxabi/roxabi-boilerplate-cf#318), so the shape is a zones error.
function refuseAppsShape(zones: Record<string, unknown>, apps: string[], source: string) {
  for (const prefix of zones.protected_prefixes as string[])
    if (/^(\.\/)?apps(\/|$)/.test(prefix) && !/^apps\/[^/]+\/$/.test(prefix))
      refuse(`${source} protected_prefixes apps entry must be exactly apps/<name>/: ${prefix}`)
  for (const [index, name] of apps.entries())
    if (name === '.' || name === '..' || apps.indexOf(name) !== index)
      refuse(`${source} protected_prefixes: invalid or repeated Kit App apps/${name}/`)
}

function rosterOf(zones: Record<string, unknown>, source: string): KitRoster {
  const apps = rosterApps(zones, source)
  refuseAppsShape(zones, apps, source)
  const listed = zones.omittable_apps
  if (!Array.isArray(listed)) refuse(`${source} must define omittable_apps (an array)`)
  const omittable: string[] = []
  for (const entry of listed) {
    if (typeof entry !== 'string') refuse(`${source} omittable_apps contains a non-string entry`)
    if (!apps.includes(entry))
      refuse(
        `${source} omittable_apps: ${JSON.stringify(entry)} names no apps/<name>/ entry of protected_prefixes`,
      )
    if (omittable.includes(entry)) refuse(`${source} omittable_apps lists ${entry} twice`)
    omittable.push(entry)
  }
  return { apps, omittable }
}

function zonesPath(zones: Record<string, unknown>, key: string, fallback: string): string {
  const value = zones[key]
  return typeof value === 'string' && value ? value : fallback
}

/** Parses the roster and `omittable_apps` from zones text; any bad entry fails the zones check. */
export function parseKitRoster(text: string, source = ZONES_FILE): KitRoster {
  return rosterOf(readZones(text, source), source)
}

/** The full Kit App roster, in `protected_prefixes` order. */
export function kitAppNames(zonesFile: string): string[] {
  const text = decode(readFileSync(zonesFile), 'zero-edit zones')
  try {
    return rosterApps(readZones(text, 'zero-edit zones'), 'zero-edit zones')
  } catch (error) {
    // Keep the historical messages for callers that match on them.
    if (error instanceof KitAppsError && /names no apps/.test(error.message))
      throw new Error('protected_prefixes names no apps/<name>/')
    if (error instanceof KitAppsError && /invalid path/.test(error.message))
      throw new Error('invalid path in protected_prefixes')
    throw error
  }
}

export function readKitRoster(root: string): KitRoster {
  return rosterOf(zonesAt(root), ZONES_FILE)
}

function declaredEntries(text: string): unknown[] {
  let value: unknown
  try {
    value = JSON.parse(text)
    parsePackageManifest(text)
  } catch (error) {
    refuse(`${OMISSION_FILE}: invalid JSON: ${error instanceof Error ? error.message : error}`)
  }
  if (!isObject(value)) refuse(`${OMISSION_FILE}: must be a JSON object`)
  const unknownKey = Object.keys(value).find((key) => key !== 'version' && key !== 'apps')
  if (unknownKey !== undefined)
    refuse(`${OMISSION_FILE}: unknown key ${JSON.stringify(unknownKey)}`)
  if (value.version !== 1) refuse(`${OMISSION_FILE}: version must be 1`)
  const apps = value.apps
  if (!Array.isArray(apps) || apps.length === 0)
    refuse(`${OMISSION_FILE}: apps must be a non-empty array of Kit App names`)
  return apps
}

/**
 * Validates the declaration text against a roster (ADR-0027 D2): `version` 1, a non-empty `apps`
 * array of distinct roster names, no other key, strict JSON without duplicate keys. Every entry
 * must be omittable. Returns the names in roster order.
 */
export function parseOmissionDeclaration(text: string, roster: KitRoster): string[] {
  const declared = new Set<string>()
  for (const [index, entry] of declaredEntries(text).entries()) {
    if (typeof entry !== 'string') refuse(`${OMISSION_FILE}: apps[${index}] must be a string`)
    if (declared.has(entry)) refuse(`${OMISSION_FILE}: ${entry}: listed twice`)
    declared.add(entry)
    if (!roster.apps.includes(entry))
      refuse(`${OMISSION_FILE}: ${JSON.stringify(entry)}: unknown Kit App`)
    if (!roster.omittable.includes(entry))
      refuse(
        `${OMISSION_FILE}: ${entry}: not omittable (absent from omittable_apps in the inherited ${ZONES_FILE})`,
      )
  }
  return roster.apps.filter((name) => declared.has(name))
}

function lstatOrUndefined(path: string) {
  try {
    return lstatSync(path)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return
    throw error
  }
}

/** Like Bun and Coverage, follows symbolic links; undefined when absent or dangling. */
function statOrUndefined(path: string) {
  try {
    return statSync(path)
  } catch (error) {
    // A path through a regular file does not exist either.
    if (error instanceof Error && 'code' in error && /^(?:ENOENT|ENOTDIR)$/.test(`${error.code}`))
      return
    throw error
  }
}

function git(root: string, args: string[], env: NodeJS.ProcessEnv): Buffer {
  try {
    return execFileSync('git', args, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (error) {
    const stderr =
      error instanceof Error && 'stderr' in error ? String(error.stderr ?? '').trim() : ''
    return refuse(`git ${args[0]} failed${stderr ? `: ${stderr}` : ''}`)
  }
}

function readDeclaration(root: string): string | undefined {
  const stat = lstatOrUndefined(join(root, OMISSION_FILE))
  if (!stat) return undefined
  if (!stat.isFile()) refuse(`${OMISSION_FILE}: must be a regular file, not a symbolic link`)
  // lstat follows the directories above the file: none of them may be a link either.
  for (const dir of ['config', 'config/product'])
    if (!lstatSync(join(root, dir)).isDirectory())
      refuse(`${OMISSION_FILE}: ${dir} must be a directory, not a symbolic link`)
  return decode(readFileSync(join(root, OMISSION_FILE)), OMISSION_FILE)
}

function walkLeftover(root: string, dir: string): string | undefined {
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`
    if (entry.isSymbolicLink()) return path
    if (entry.isDirectory()) {
      if (LEFTOVER_DIRECTORIES.has(entry.name)) continue
      const found = walkLeftover(root, path)
      if (found) return found
      continue
    }
    return path
  }
  return undefined
}

/** The first path that makes an omitted App present (ADR-0027 D3), or undefined. */
export function omittedAppLeftover(
  root: string,
  name: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const dir = `apps/${name}`
  // Tracked, HEAD-held (staged removal is not pushed), or untracked non-ignored entries count.
  let listed: string | undefined
  try {
    listed = checkoutListedPaths(root, { untracked: true, pathspecs: [`:(literal)${dir}`] }, env)[0]
  } catch (error) {
    if (error instanceof CheckoutGitError) return refuse(error.message)
    throw error
  }
  if (listed) return listed
  const stat = lstatOrUndefined(join(root, dir))
  if (!stat) return undefined
  if (!stat.isDirectory()) return dir
  // On disk any file or link counts, ignored or not, except under the named leftover directories.
  return walkLeftover(root, dir)
}

function treeMode(root: string, env: NodeJS.ProcessEnv): string {
  try {
    return resolveTreeIdentity({ root, env }).mode
  } catch (error) {
    return refuse(`${OMISSION_FILE}: ${error instanceof Error ? error.message : error}`)
  }
}

/** The inherited Kit commit of a Product and the marker that names it. */
function inheritance(root: string, zones: Record<string, unknown>, env: NodeJS.ProcessEnv) {
  if (treeMode(root, env) !== 'product')
    refuse(`${OMISSION_FILE}: a Kit tree cannot declare omitted Kit Apps`)
  const marker = zonesPath(zones, 'inheritance_file', DEFAULT_INHERITANCE_FILE)
  const doc: unknown = JSON.parse(decode(readFileSync(join(root, marker)), marker))
  const commit = String((isObject(doc) && doc.upstreamCommit) || '')
    .trim()
    .toLowerCase()
  if (!/^[0-9a-f]{40}$/.test(commit)) refuse(`${marker}: upstreamCommit must be a full commit SHA`)
  return { commit, marker }
}

/** The roster at the inherited commit: its `omittable_apps` is the only eligibility (D2). */
function inheritedRoster(root: string, commit: string, env: NodeJS.ProcessEnv): KitRoster {
  const source = `${ZONES_FILE} at the inherited commit ${commit}`
  return parseKitRoster(decode(git(root, ['show', `${commit}:${ZONES_FILE}`], env), source), source)
}

function inheritedPackageName(
  root: string,
  commit: string,
  name: string,
  env: NodeJS.ProcessEnv,
): string {
  const path = `apps/${name}/package.json`
  let manifest: unknown
  try {
    manifest = JSON.parse(decode(git(root, ['show', `${commit}:${path}`], env), path))
  } catch (error) {
    return refuse(
      `${name}: cannot read its manifest at the inherited commit ${commit}: ${error instanceof Error ? error.message : error}`,
    )
  }
  if (!isObject(manifest) || typeof manifest.name !== 'string' || !manifest.name)
    refuse(`${name}: its manifest at the inherited commit names no package`)
  return manifest.name
}

/** Strict JSON, as Bun reads it: a duplicate key is refused rather than silently resolved. */
function readManifest(root: string, path: string): Record<string, unknown> {
  let value: unknown
  try {
    value = parsePackageManifest(decode(readFileSync(join(root, path)), path))
  } catch (error) {
    if (error instanceof KitAppsError) throw error
    refuse(`${path}: invalid manifest: ${error instanceof Error ? error.message : error}`)
  }
  if (!isObject(value)) refuse(`${path} must be a JSON object`)
  return value
}

/** The workspace directories Bun discovers: literal entries and `<base>/*` globs, links followed. */
function workspaceDirs(root: string): string[] {
  const workspaces = readManifest(root, 'package.json').workspaces
  const globs: unknown[] = Array.isArray(workspaces)
    ? workspaces
    : isObject(workspaces) && Array.isArray(workspaces.packages)
      ? workspaces.packages
      : []
  return globs.flatMap((glob) => {
    const base = typeof glob === 'string' ? glob.replace(/\/\*$/, '') : undefined
    if (base === undefined || !base || /[*?[\]{}!]/.test(base))
      refuse(`package.json: unsupported workspace pattern ${JSON.stringify(glob)}`)
    if (base === glob) return [base]
    if (!statOrUndefined(join(root, base))?.isDirectory()) return []
    // A glob matches directories only: a file such as `apps/README.md` is no workspace.
    return readdirSync(join(root, base))
      .sort()
      .map((name) => `${base}/${name}`)
      .filter((dir) => statOrUndefined(join(root, dir))?.isDirectory())
  })
}

/** Manifests Bun reads besides the omitted Apps: the root and every discovered workspace. */
function remainingManifests(root: string): string[] {
  const manifests = ['package.json']
  for (const dir of workspaceDirs(root)) {
    const path = `${dir}/package.json`
    if (statOrUndefined(join(root, path))?.isFile()) manifests.push(path)
  }
  return manifests
}

/**
 * `workspace:`, `file:`, `link:` and `npm:` specs name a package or a directory, not a range;
 * Bun reads a bare relative or absolute path as a `file:` spec.
 */
function specTarget(spec: unknown): { protocol: string; target: string } | undefined {
  if (typeof spec !== 'string') return undefined
  const match = /^(workspace|file|link|npm):(.+)$/.exec(spec)
  if (match) return { protocol: match[1], target: match[2] }
  return /^(?:\.{1,2}\/|\/)/.test(spec) ? { protocol: 'file', target: spec } : undefined
}

/** Whether one dependency entry of `manifest` reaches the package or the directory of an App. */
function reachesApp(
  root: string,
  manifest: string,
  dep: string,
  spec: unknown,
  [name, pkg]: [string, string],
) {
  if (dep === pkg) return true
  const alias = specTarget(spec)
  if (!alias) return false
  const { protocol, target } = alias
  if (target === pkg || target.startsWith(`${pkg}@`)) return true
  const path =
    protocol === 'file' ||
    target.startsWith('.') ||
    target.startsWith('/') ||
    (protocol === 'workspace' && target.includes('/') && !target.startsWith('@'))
  if (!path) return false
  // Bun resolves a relative target from the workspace directory, even for a linked manifest.
  const dir = join(root, manifest, '..')
  return isUnderKitApp(relative(root, resolve(dir, target)).replaceAll('\\', '/'), name)
}

function refuseSection(root: string, path: string, section: string, deps: object, apps: AppPkgs) {
  for (const app of apps)
    for (const [dep, spec] of Object.entries(deps))
      if (reachesApp(root, path, dep, spec, app))
        refuse(`${app[0]}: omitted, but ${path} ${section} ${dep} depends on its package ${app[1]}`)
}

type AppPkgs = Map<string, string>

function refuseDependents(root: string, packages: AppPkgs, manifests: readonly string[]) {
  for (const path of manifests) {
    const manifest = readManifest(root, path)
    for (const section of dependencySections) {
      const deps = manifest[section]
      if (isObject(deps)) refuseSection(root, path, section, deps, packages)
    }
  }
}

/** A Product declaration file; Coverage and zero-edit follow a link to it, and so does this. */
function declarationText(root: string, file: string): string | undefined {
  const stat = statOrUndefined(join(root, file))
  if (!stat) return undefined
  if (!stat.isFile()) refuse(`${file} must be a file`)
  return decode(readFileSync(join(root, file)), file)
}

/** Product text declarations (`<tier> <workspace>`, `<workspace> <count>`): shell-style fields. */
function declaredLines(text: string): [number, string[]][] {
  return text
    .replaceAll('\0', '')
    .split('\n')
    .map((raw, index): [number, string[]] => [
      index,
      raw
        .split('#', 1)[0]
        .split(/[ \t]+/)
        .filter(Boolean),
    ])
    .filter(([, fields]) => fields.length > 0)
}

/** Source location for diagnostics after the coverage planner has resolved the declaration. */
export function productPartitionLocation(root: string, workspace: string): string | undefined {
  const text = declarationText(root, PARTITIONS_FILE)
  if (text === undefined) return undefined
  for (const [index, [declared]] of declaredLines(text)) {
    if (declared === workspace) return `${PARTITIONS_FILE}:${index + 1}`
  }
  return undefined
}

function refuseDeclaredLines(root: string, file: string, omitted: string[]) {
  const text = declarationText(root, file)
  if (text === undefined) return
  for (const [index, fields] of declaredLines(text)) {
    for (const field of fields) {
      const name = omitted.find((app) => isUnderKitApp(field.replace(/\/+$/, ''), app))
      if (name) refuse(`${name}: omitted, but ${file}:${index + 1} declares ${field}`)
    }
  }
}

// A partition is optional even when the Product omits example-api. Validate any declared
// Product partitions before other no-install omission consumers proceed.
function validateOmissionPartitions(
  root: string,
  omitted: string[],
  apps: string[],
  manifests: readonly string[],
) {
  if (!omitted.includes(EXAMPLE_API_APP)) return
  const text = declarationText(root, PARTITIONS_FILE)
  if (text === undefined) return
  for (const [index, fields] of declaredLines(text)) {
    const [workspace = '', count = ''] = fields
    const own =
      fields.length === 2 &&
      partitionShape(workspace, count) &&
      !apps.some((name) => isUnderKitApp(workspace, name))
    if (!own)
      refuse(
        `${EXAMPLE_API_APP}: omitted, but ${PARTITIONS_FILE}:${index + 1} is not a partition of a Product App (\`apps/<name> <2-8>\`, outside the Kit Apps) (ADR-0027 D5)`,
      )
    if (
      !(
        manifests.includes(`${workspace}/package.json`) &&
        lstatOrUndefined(join(root, workspace))?.isDirectory()
      )
    )
      refuse(
        `${EXAMPLE_API_APP}: omitted, but ${PARTITIONS_FILE}:${index + 1} does not name a discovered Product App workspace: ${workspace} (ADR-0027 D5)`,
      )
  }
}

function refuseExceptions(root: string, file: string, omitted: string[]) {
  const text = declarationText(root, file)
  if (text === undefined) return
  let doc: unknown
  try {
    doc = JSON.parse(text)
  } catch (error) {
    refuse(`${file}: invalid JSON: ${error instanceof Error ? error.message : error}`)
  }
  const entries = isObject(doc) && Array.isArray(doc.exceptions) ? doc.exceptions : []
  for (const entry of entries) {
    const path = isObject(entry) && typeof entry.path === 'string' ? entry.path : ''
    const name = omitted.find((app) => isUnderKitApp(path.replace(/^\.\//, ''), app))
    if (name) refuse(`${name}: omitted, but ${file} holds an exception for ${path}`)
  }
}

function refuseMissingCarried(root: string, carried: string[]) {
  for (const name of carried) {
    const manifest = `apps/${name}/package.json`
    if (!lstatOrUndefined(join(root, manifest))?.isFile())
      refuse(
        `${name}: undeclared omission: ${manifest} is missing; restore the App from the inherited commit, or declare it in ${OMISSION_FILE}`,
      )
  }
}

/**
 * The Kit Apps of a checkout, after validating the omission declaration against the tree
 * (ADR-0027 D3). Throws a KitAppsError naming the App and the rule. Git runs with `env`: Root
 * passes its tasks' environment, lock stability its no-lazy-fetch one.
 */
export function loadKitApps(root: string, env: NodeJS.ProcessEnv = process.env): KitApps {
  const zones = zonesAt(root)
  const roster = rosterOf(zones, ZONES_FILE)
  const text = readDeclaration(root)
  if (text === undefined) {
    refuseMissingCarried(root, roster.apps)
    return { ...roster, omitted: [], carried: roster.apps }
  }
  const { commit, marker } = inheritance(root, zones, env)
  const omitted = parseOmissionDeclaration(text, inheritedRoster(root, commit, env))
  const carried = roster.apps.filter((name) => !omitted.includes(name))
  refuseMissingCarried(root, carried)
  for (const name of omitted) {
    const leftover = omittedAppLeftover(root, name, env)
    if (leftover) refuse(`${name}: declared omitted but present: ${leftover}`)
  }
  const packages = new Map(
    omitted.map((name) => [name, inheritedPackageName(root, commit, name, env)]),
  )
  const manifests = remainingManifests(root)
  refuseDependents(root, packages, manifests)
  refuseDeclaredLines(root, COVERAGE_ORDER_FILE, omitted)
  refuseDeclaredLines(root, PARTITIONS_FILE, omitted)
  validateOmissionPartitions(root, omitted, roster.apps, manifests)
  refuseExceptions(root, zonesPath(zones, 'exceptions_file', DEFAULT_EXCEPTIONS_FILE), omitted)
  const inputs = [ZONES_FILE, OMISSION_FILE, marker]
  return { ...roster, omitted, carried, inheritedCommit: commit, inputs }
}
