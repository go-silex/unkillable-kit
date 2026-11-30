import { execFileSync } from 'node:child_process'
import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolveTreeIdentity } from '../resolve-tree-identity'
import { parsePackageManifest } from './jsonc-strict'

/**
 * ADR-0027 D3: the only parser of the Kit App roster (`apps/<name>/` entries of
 * `protected_prefixes`, plus `omittable_apps`) and of the Product omission declaration.
 * Git and built-in modules only: every Root entrypoint runs it before an install.
 */

export const ZONES_FILE = 'config/kit/zero-edit-zones.json'
export const OMISSION_FILE = 'config/product/omitted-kit-apps.json'
const COVERAGE_ORDER_FILE = 'config/product/coverage-order.txt'
const PARTITIONS_FILE = 'config/product/coverage-partitions.txt'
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

const dependencySections = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
] as const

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
  let text: string
  try {
    text = utf8.decode(readFileSync(zonesFile))
  } catch (error) {
    if (error instanceof TypeError) throw new Error('invalid UTF-8 in zero-edit zones')
    throw error
  }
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
        `${OMISSION_FILE}: ${entry}: not omittable (absent from omittable_apps in ${ZONES_FILE})`,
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

function git(root: string, args: string[]): Buffer {
  try {
    return execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (error) {
    const stderr =
      error instanceof Error && 'stderr' in error ? String(error.stderr ?? '').trim() : ''
    return refuse(`git ${args[0]} failed${stderr ? `: ${stderr}` : ''}`)
  }
}

function readDeclaration(root: string): string | undefined {
  const path = join(root, OMISSION_FILE)
  const stat = lstatOrUndefined(path)
  if (!stat) return undefined
  if (!stat.isFile()) refuse(`${OMISSION_FILE}: must be a regular file, not a symbolic link`)
  return decode(readFileSync(path), OMISSION_FILE)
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
export function omittedAppLeftover(root: string, name: string): string | undefined {
  const dir = `apps/${name}`
  // Tracked or staged entries always count; so do untracked files that no ignore rule covers.
  const listed = git(root, [
    'ls-files',
    '-z',
    '--cached',
    '--others',
    '--exclude-standard',
    '--',
    `:(literal)${dir}`,
  ])
    .toString('utf8')
    .split('\0')
    .find(Boolean)
  if (listed) return listed
  const stat = lstatOrUndefined(join(root, dir))
  if (!stat) return undefined
  if (!stat.isDirectory()) return dir
  // On disk any file or link counts, ignored or not, except under the named leftover directories.
  return walkLeftover(root, dir)
}

function treeMode(root: string): string {
  try {
    return resolveTreeIdentity({ root }).mode
  } catch (error) {
    return refuse(`${OMISSION_FILE}: ${error instanceof Error ? error.message : error}`)
  }
}

function inheritedCommit(root: string, zones: Record<string, unknown>): string {
  if (treeMode(root) !== 'product')
    refuse(`${OMISSION_FILE}: a Kit tree cannot declare omitted Kit Apps`)
  const marker = zonesPath(zones, 'inheritance_file', DEFAULT_INHERITANCE_FILE)
  const doc: unknown = JSON.parse(decode(readFileSync(join(root, marker)), marker))
  const sha = String((isObject(doc) && doc.upstreamCommit) || '')
    .trim()
    .toLowerCase()
  if (!/^[0-9a-f]{40}$/.test(sha)) refuse(`${marker}: upstreamCommit must be a full commit SHA`)
  return sha
}

function inheritedPackageName(root: string, commit: string, name: string): string {
  const path = `apps/${name}/package.json`
  let manifest: unknown
  try {
    manifest = JSON.parse(decode(git(root, ['show', `${commit}:${path}`]), path))
  } catch (error) {
    return refuse(
      `${name}: cannot read its manifest at the inherited commit ${commit}: ${error instanceof Error ? error.message : error}`,
    )
  }
  if (!isObject(manifest) || typeof manifest.name !== 'string' || !manifest.name)
    refuse(`${name}: its manifest at the inherited commit names no package`)
  return manifest.name
}

function readManifest(root: string, path: string): Record<string, unknown> {
  const value: unknown = JSON.parse(decode(readFileSync(join(root, path)), path))
  if (!isObject(value)) refuse(`${path} must be a JSON object`)
  return value
}

function workspaceBases(root: string): string[] {
  const workspaces = readManifest(root, 'package.json').workspaces
  const globs: unknown[] = Array.isArray(workspaces)
    ? workspaces
    : isObject(workspaces) && Array.isArray(workspaces.packages)
      ? workspaces.packages
      : []
  return globs.map((glob) => {
    const base = typeof glob === 'string' ? /^([^*]+)\/\*$/.exec(glob)?.[1] : undefined
    return base ?? refuse(`package.json: unsupported workspace pattern ${JSON.stringify(glob)}`)
  })
}

/** Manifests Bun reads besides the omitted Apps: the root and every discovered workspace. */
function remainingManifests(root: string): string[] {
  const manifests = ['package.json']
  for (const base of workspaceBases(root)) {
    if (!lstatOrUndefined(join(root, base))?.isDirectory()) continue
    const names = readdirSync(join(root, base), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
    for (const name of names) {
      const path = `${base}/${name}/package.json`
      if (lstatOrUndefined(join(root, path))?.isFile()) manifests.push(path)
    }
  }
  return manifests
}

function refuseDependents(root: string, packages: Map<string, string>) {
  for (const path of remainingManifests(root)) {
    const manifest = readManifest(root, path)
    for (const section of dependencySections) {
      const deps = manifest[section]
      if (!isObject(deps)) continue
      for (const [app, pkg] of packages)
        if (Object.hasOwn(deps, pkg))
          refuse(`${app}: omitted, but ${path} ${section} depends on its package ${pkg}`)
    }
  }
}

/** Product text declarations (`<tier> <workspace>`, `<workspace> <count>`): shell-style fields. */
function refuseDeclaredLines(root: string, file: string, omitted: string[]) {
  const stat = lstatOrUndefined(join(root, file))
  if (!stat) return
  if (!stat.isFile()) refuse(`${file} must be a regular file`)
  const lines = decode(readFileSync(join(root, file)), file)
    .replaceAll('\0', '')
    .split('\n')
  for (const [index, raw] of lines.entries()) {
    const fields = raw
      .split('#', 1)[0]
      .split(/[ \t]+/)
      .filter(Boolean)
    for (const field of fields) {
      const name = omitted.find((app) => isUnderKitApp(field.replace(/\/+$/, ''), app))
      if (name) refuse(`${name}: omitted, but ${file}:${index + 1} declares ${field}`)
    }
  }
}

function refuseExceptions(root: string, file: string, omitted: string[]) {
  const stat = lstatOrUndefined(join(root, file))
  if (!stat) return
  if (!stat.isFile()) refuse(`${file} must be a regular file`)
  let doc: unknown
  try {
    doc = JSON.parse(decode(readFileSync(join(root, file)), file))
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

/**
 * The Kit Apps of a checkout, after validating the omission declaration against the tree
 * (ADR-0027 D3). Throws a KitAppsError naming the App and the rule.
 */
export function loadKitApps(root: string): KitApps {
  const zones = zonesAt(root)
  const roster = rosterOf(zones, ZONES_FILE)
  const text = readDeclaration(root)
  const commit = text === undefined ? undefined : inheritedCommit(root, zones)
  const omitted = text === undefined ? [] : parseOmissionDeclaration(text, roster)
  const carried = roster.apps.filter((name) => !omitted.includes(name))
  for (const name of carried) {
    const manifest = `apps/${name}/package.json`
    if (!lstatOrUndefined(join(root, manifest))?.isFile())
      refuse(
        `${name}: undeclared omission: ${manifest} is missing; restore the App from the inherited commit, or declare it in ${OMISSION_FILE}`,
      )
  }
  if (!commit) return { ...roster, omitted, carried }
  for (const name of omitted) {
    const leftover = omittedAppLeftover(root, name)
    if (leftover) refuse(`${name}: declared omitted but present: ${leftover}`)
  }
  const packages = new Map(omitted.map((name) => [name, inheritedPackageName(root, commit, name)]))
  refuseDependents(root, packages)
  refuseDeclaredLines(root, COVERAGE_ORDER_FILE, omitted)
  refuseDeclaredLines(root, PARTITIONS_FILE, omitted)
  refuseExceptions(root, zonesPath(zones, 'exceptions_file', DEFAULT_EXCEPTIONS_FILE), omitted)
  return { ...roster, omitted, carried, inheritedCommit: commit }
}
