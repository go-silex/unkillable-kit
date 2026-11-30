import { execFileSync } from 'node:child_process'
import { lstatSync } from 'node:fs'
import { join } from 'node:path'

type Zones = { protected_files?: string[]; protected_prefixes?: string[] }

function isProtected(path: string, zones: Zones) {
  return (
    zones.protected_files?.includes(path) === true ||
    zones.protected_prefixes?.some((prefix) => path.startsWith(prefix)) === true
  )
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

const dependencySections = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
]
const packageName = /^(?:@[a-z0-9._-]+\/[a-z0-9_-][a-z0-9._-]*|[a-z0-9-][a-z0-9._-]*)$/

function isPackageName(name: string) {
  return (
    name.length <= 214 &&
    packageName.test(name) &&
    name !== 'node_modules' &&
    name !== 'favicon.ico'
  )
}

function manifestObject(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error(`${label} must be an object`)
  return value as Record<string, unknown>
}

function isRegistrySpec(spec: string) {
  // npm: aliases are registry dependencies, tracked here by their declared names.
  return spec.startsWith('npm:') || !(/[:/\\]/.test(spec) || spec.endsWith('.tgz'))
}

const manifestPathspec = ':(glob)**/package.json'
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

// Even an active zero-edit exception must not let Product changes control the skip list.
function requireInheritedManifests(
  root: string,
  base: string,
  isKitManifest: (path: string) => boolean,
) {
  for (const args of [
    ['diff', base, 'HEAD'],
    ['diff', 'HEAD'],
    ['diff', '--cached'],
  ]) {
    const paths = git(root, [...args, '--no-renames', '--name-only', '-z', '--', manifestPathspec])
    if (paths.split('\0').some(isKitManifest))
      throw new Error('protected Kit manifests must match the inherited baseline')
  }
}

function collectRegistryNames(bytes: Buffer, path: string, names: Set<string>) {
  let value: unknown
  try {
    value = JSON.parse(utf8.decode(bytes))
  } catch (error) {
    throw new Error(`cannot read Kit manifest ${path}`, { cause: error })
  }
  const manifest = manifestObject(value, path)
  for (const section of dependencySections) {
    if (manifest[section] === undefined) continue
    const location = `${path} ${section}`
    for (const [name, spec] of Object.entries(manifestObject(manifest[section], location))) {
      if (!isPackageName(name))
        throw new Error(`${location}: invalid package name ${JSON.stringify(name)}`)
      if (typeof spec !== 'string') throw new Error(`${location}: ${name} must have a string spec`)
      if (isRegistrySpec(spec.trim())) names.add(name)
    }
  }
}

export function kitRegistryDependencyNames(root: string, zones: Zones, base: string) {
  const isKitManifest = (path: string) => path === 'package.json' || isProtected(path, zones)
  requireInheritedManifests(root, base, isKitManifest)

  const names = new Set<string>()
  const entries = git(root, ['ls-files', '--stage', '-z', '--', manifestPathspec])
  for (const entry of entries.split('\0')) {
    if (!entry) continue
    const [, mode, blob, stage, path] = /^(\d+) ([0-9a-f]+) (\d)\t(.+)$/s.exec(entry) ?? []
    if (!path) throw new Error('malformed package.json index entry')
    if (!isKitManifest(path)) continue
    if (stage !== '0' || (mode !== '100644' && mode !== '100755'))
      throw new Error(`noncanonical Kit manifest: ${path}`)
    validateManifestPath(root, path, 'Kit')
    collectRegistryNames(
      execFileSync('git', ['cat-file', 'blob', blob], { cwd: root }),
      path,
      names,
    )
  }
  return [...names].sort()
}

function validateProductManifest(
  root: string,
  mode: string,
  stage: string,
  path: string,
  name: string,
) {
  if (
    !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) ||
    name === '.' ||
    name === '..' ||
    stage !== '0' ||
    mode !== '100644'
  )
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
  if (kitNames.some((name, i) => !isPackageName(name) || (i && kitNames[i - 1] >= name)))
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
