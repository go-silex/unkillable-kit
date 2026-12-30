import { execFileSync } from 'node:child_process'
import { lstatSync } from 'node:fs'
import { join, posix } from 'node:path'
import {
  dependencySections,
  isUnderKitApp,
  type KitApps,
  loadKitApps,
  readKitRoster,
} from './kit-apps.ts'
import { parentProjection } from './kit-only.ts'

type Zones = { protected_files?: string[]; protected_prefixes?: string[] }

function isProtected(path: string, zones: Zones) {
  return (
    zones.protected_files?.includes(path) === true ||
    zones.protected_prefixes?.some((prefix) => path.startsWith(prefix)) === true
  )
}

function isKitManifest(path: string, zones: Zones, apps: string[]) {
  if (path === 'package.json') return true
  // Match zero-edit's App ownership rule. A protected_files entry alone does not make a Kit App.
  if (path.startsWith('apps/')) return apps.some((app) => isUnderKitApp(path, app))
  return isProtected(path, zones) || zones.protected_prefixes?.includes(`${path}/`) === true
}

function git(root: string, args: string[]) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' })
}

function validateManifestPath(root: string, path: string, owner: string) {
  const parts = path.split('/')
  for (let i = 1; i <= parts.length; i++) {
    const stat = lstatSync(join(root, ...parts.slice(0, i)))
    if (i === parts.length ? !stat.isFile() : !stat.isDirectory())
      throw new Error(`noncanonical ${owner} manifest: ${path}`)
  }
}

// Names come from inherited manifests; only enforce the bounds needed for rendering.
// Dependabot interprets asterisks as wildcards even inside quoted YAML strings.
const dependencyName = /^[^*\s\p{Cc}]{1,214}$/u

function manifestObject(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error(`${label} must be an object`)
  return value as Record<string, unknown>
}

const manifestPathspec = ':(glob)**/package.json'
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

// Even an active zero-edit exception must not let Product changes control the skip list.
export function validateInheritedKitManifests(
  root: string,
  zones: Zones,
  base: string,
  kitApps: KitApps,
) {
  const { apps, omitted, inheritedCommit } = kitApps
  if (inheritedCommit && inheritedCommit !== base.toLowerCase())
    throw new Error('omitted Kit App manifests must use the inherited commit')
  function canonicalChange(path: string, status: string) {
    if (status === 'D') return omitted.some((app) => isUnderKitApp(path, app))
    if (status !== 'M' || path !== 'package.json') return false
    const projected = parentProjection(base, (...args) => git(root, args))
    return projected && git(root, ['show', 'HEAD:package.json']) === projected.manifest
  }
  const changes = ['--no-renames', '--name-status', '-z', '--', manifestPathspec]
  for (const [args, allowOmissions] of [
    [['diff', base, 'HEAD'], true],
    [['diff', 'HEAD'], false],
    [['diff', '--cached'], false],
  ] as const) {
    const fields = git(root, [...args, ...changes]).split('\0')
    for (let i = 0; i + 1 < fields.length; i += 2) {
      const status = fields[i]
      const path = fields[i + 1]
      if (!isKitManifest(path, zones, apps)) continue
      if (allowOmissions && canonicalChange(path, status)) continue
      throw new Error('protected Kit manifests must match the inherited baseline')
    }
  }
}

function readKitManifest(root: string, path: string, blob: string) {
  let value: unknown
  try {
    const bytes = execFileSync('git', ['cat-file', 'blob', blob], { cwd: root })
    value = JSON.parse(utf8.decode(bytes))
  } catch (error) {
    throw new Error(`cannot read Kit manifest ${path}`, { cause: error })
  }
  return manifestObject(value, path)
}

const registrySpec = /^(?:\^|~|>=|<=|>|<|=)?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const archiveSuffix = /\.(?:tgz|tar(?:\.gz)?)$/i

function isRegistryDependency(spec: unknown, name: string, location: string) {
  if (typeof spec !== 'string') throw new Error(`${location}: ${name} must have a string spec`)
  const trimmed = spec.trim()
  if (trimmed.startsWith('workspace:')) return false
  if (!archiveSuffix.test(trimmed) && registrySpec.test(trimmed)) return true
  throw new Error(
    `unsupported dependency spec in Kit workspace manifest ${location}: ${name}@${trimmed}; extend scripts/kit/lib/product-dependabot.ts`,
  )
}

function collectRegistryNames(manifest: Record<string, unknown>, path: string, names: Set<string>) {
  for (const section of dependencySections) {
    if (manifest[section] === undefined) continue
    const location = `${path} ${section}`
    for (const [name, spec] of Object.entries(manifestObject(manifest[section], location))) {
      if (!dependencyName.test(name))
        throw new Error(`${location}: invalid package name ${JSON.stringify(name)}`)
      if (isRegistryDependency(spec, name, location)) names.add(name)
    }
  }
}

type ManifestEntry = { mode: string; blob: string; stage: string; path: string }

function parseManifestEntry(entry: string): ManifestEntry {
  const [, mode, blob, stage, path] = /^(\d+) ([0-9a-f]+) (\d)\t(.+)$/s.exec(entry) ?? []
  if (!path) throw new Error('malformed package.json index entry')
  return { mode, blob, stage, path }
}

function inheritedOmittedManifests(root: string, base: string, omitted: string[]): ManifestEntry[] {
  if (!omitted.length) return []
  return git(root, [
    '--literal-pathspecs',
    'ls-tree',
    '-r',
    '-z',
    base,
    '--',
    ...omitted.map((app) => `apps/${app}`),
  ])
    .split('\0')
    .flatMap((entry) => {
      const [, mode, blob, path] = /^(\d+) \S+ ([0-9a-f]+)\t(.+)$/s.exec(entry) ?? []
      return path?.endsWith('/package.json') ? [{ mode, blob, stage: '0', path }] : []
    })
}

function readCanonicalKitManifest(
  root: string,
  { path, stage, mode, blob }: ManifestEntry,
  inherited: boolean,
) {
  if (stage !== '0' || (mode !== '100644' && mode !== '100755'))
    throw new Error(`noncanonical Kit manifest: ${path}`)
  if (!inherited) validateManifestPath(root, path, 'Kit')
  return readKitManifest(root, path, blob)
}

const workspacePattern =
  /^(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*(?:\/\*)?$/

function workspacePatterns(rootManifest: Record<string, unknown>): string[] {
  const workspaces = rootManifest.workspaces
  if (workspaces === undefined) return []
  const patterns = Array.isArray(workspaces)
    ? workspaces
    : manifestObject(workspaces, 'package.json workspaces').packages
  if (!Array.isArray(patterns)) throw new Error('package.json workspace patterns must be an array')
  for (const pattern of patterns) {
    if (typeof pattern !== 'string' || !workspacePattern.test(pattern))
      throw new Error(
        `unsupported workspace pattern in package.json: ${JSON.stringify(pattern)}; extend scripts/kit/lib/product-dependabot.ts`,
      )
  }
  return patterns
}

function matchesWorkspace(directory: string, patterns: string[]) {
  return patterns.some((pattern) =>
    pattern.endsWith('/*')
      ? posix.dirname(directory) === pattern.slice(0, -2) &&
        !posix.basename(directory).startsWith('.')
      : directory === pattern,
  )
}

export function indexedKitRegistryDependencyNames(root: string, zones: Zones) {
  return registryDependencyNames(root, zones, readKitRoster(root).apps, [])
}

function registryDependencyNames(
  root: string,
  zones: Zones,
  apps: string[],
  inherited: ManifestEntry[],
) {
  const entries = git(root, ['ls-files', '--stage', '-z', '--', manifestPathspec])
    .split('\0')
    .filter(Boolean)
    .map(parseManifestEntry)
  const rootEntry = entries.find((entry) => entry.path === 'package.json')
  if (!rootEntry) throw new Error('missing tracked Kit manifest: package.json')
  const rootManifest = readCanonicalKitManifest(root, rootEntry, false)
  const patterns = workspacePatterns(rootManifest)
  const names = new Set<string>()
  collectRegistryNames(rootManifest, rootEntry.path, names)
  collectWorkspaceRegistryNames(
    root,
    entries,
    patterns,
    names,
    false,
    (path) => path !== rootEntry.path && isKitManifest(path, zones, apps),
  )
  collectWorkspaceRegistryNames(root, inherited, patterns, names, true, () => true)
  return [...names].sort()
}

function collectWorkspaceRegistryNames(
  root: string,
  entries: ManifestEntry[],
  patterns: string[],
  names: Set<string>,
  inherited: boolean,
  owns: (path: string) => boolean,
) {
  for (const entry of entries) {
    const { path } = entry
    if (!(owns(path) && matchesWorkspace(posix.dirname(path), patterns))) continue
    const manifest = readCanonicalKitManifest(root, entry, inherited)
    if (typeof manifest.name !== 'string' || !manifest.name)
      throw new Error(`Kit workspace manifest ${path} has no name`)
    collectRegistryNames(manifest, path, names)
  }
}

export function kitRegistryDependencyNames(
  root: string,
  zones: Zones,
  base: string,
  kitApps: KitApps = loadKitApps(root),
) {
  validateInheritedKitManifests(root, zones, base, kitApps)
  const { apps, omitted } = kitApps
  return registryDependencyNames(root, zones, apps, inheritedOmittedManifests(root, base, omitted))
}

function validateProductManifest(
  root: string,
  mode: string,
  stage: string,
  path: string,
  name: string,
) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || stage !== '0' || mode !== '100644')
    throw new Error(`noncanonical Product manifest: ${path}`)
  validateManifestPath(root, path, 'Product')
}

// The index is the inventory: untracked apps cannot silently expand a Dependabot scan.
export function productManifestDirectories(root: string, zones: Zones) {
  const entries = git(root, ['ls-files', '--stage', '-z', '--', 'apps/'])
    .split('\0')
    .filter(Boolean)
  const directories: string[] = []
  for (const entry of entries) {
    const match = /^(\d+) [0-9a-f]+ (\d)\t(apps\/([^/]+)\/package\.json)$/.exec(entry)
    if (!match) continue
    const [, mode, stage, path, name] = match
    if (isProtected(path, zones)) continue
    validateProductManifest(root, mode, stage, path, name)
    directories.push(`/apps/${name}`)
  }
  directories.sort()
  if (!directories.length) throw new Error('no tracked Product app manifests')
  return directories
}

export function renderProductDependabot(directories: string[], kitNames: string[]) {
  if (
    !(Array.isArray(directories) && directories.length) ||
    directories.some(
      (p, i) => !/^\/apps\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(p) || (i && directories[i - 1] >= p),
    )
  )
    throw new Error('expected sorted unique Product app directories')
  if (kitNames.some((name, i) => !dependencyName.test(name) || (i && kitNames[i - 1] >= name)))
    throw new Error('expected sorted unique Kit dependency names')
  const ignore = kitNames.length
    ? `    ignore:
${kitNames
  .map(
    (name) => `      - dependency-name: ${JSON.stringify(name)}
        update-types:
          - version-update:semver-major
          - version-update:semver-minor
          - version-update:semver-patch
`,
  )
  .join('')}`
    : ''
  // Preserve the header until go-silex/unkillable-kit#308 removes the shim.
  return `# Generated by scripts/kit/configure-product-dependabot.cjs; do not edit.
# Scan scope is not a lockfile mutation boundary. Review the entire bun.lock.
version: 2
updates:
  - package-ecosystem: bun
    directories:
${directories.map((p) => `      - ${JSON.stringify(p)}\n`).join('')}    schedule:
      interval: weekly
      day: monday
    open-pull-requests-limit: 10
    groups:
      bun-dependencies:
        patterns:
          - "*"
        update-types:
          - minor
          - patch
        exclude-patterns:
          - "wrangler"
          - "better-auth"
          - "@better-auth/*"
      better-auth:
        patterns:
          - "better-auth"
          - "@better-auth/*"
      vitest:
        patterns:
          - "vitest"
          - "@vitest/*"
        update-types:
          - major
    cooldown:
      default-days: 3
      semver-major-days: 7
      semver-minor-days: 3
      semver-patch-days: 3
    labels:
      - dependencies
${ignore}`
}
