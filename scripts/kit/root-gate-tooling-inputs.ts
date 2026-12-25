import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join, posix, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { parsePackageManifest } from './lib/jsonc-strict'
import { OMISSION_FILE } from './lib/kit-apps.ts'
import { hasAppManifestAt, keepsFullSelection, productOwnedPath } from './root-gate-ci-context'
import { kitAppPrefixes } from './root-gate-enrollment'

export const root = resolve(import.meta.dirname, '../..')
const prefixes = [
  'scripts/kit/',
  'config/kit/',
  '.github/',
  '.lefthook/',
  'tooling/',
  'packages/auth/',
  'apps/example-api/migrations/',
  'packages/db/kit-schema/',
]
const files = [
  'lefthook.yml',
  'package.json',
  'bun.lock',
  'bunfig.toml',
  'biome.json',
  'knip.ts',
  'tsconfig.json',
  'turbo.jsonc',
  'commitlint.config.cjs',
  'commitlint.config.js',
  'commitlint.config.mjs',
  'commitlint.config.ts',
  '.node-version',
  '.license-policy.json',
  '.editorconfig',
]
function isToolingInput(path: string): boolean {
  return files.includes(path) || prefixes.some((p) => path === p.slice(0, -1) || path.startsWith(p))
}

export function git(args: string[]): string {
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

// Self-tests can read live checkout inputs outside the declared classes. A
// root-relative TS call must use kitRoot; fixture path bases are not checkout inputs.
// An unbounded checkout lookup cannot prove any changed path irrelevant.
const checkoutCall = /\b(?:join|resolve)\s*\(\s*kitRoot\b/g
const literalArguments = /^((?:\s*,\s*(?:'[^'\\\r\n]+'|"[^"\\\r\n]+"|`[^`\\$\r\n]+`))+)\s*,?\s*\)/

function checkoutReferences(text: string, matches: (ref: string) => boolean): boolean {
  for (const call of text.matchAll(checkoutCall)) {
    const args = literalArguments.exec(text.slice(call.index + call[0].length))
    if (!args) return true
    const parts = [...args[1].matchAll(/'([^']+)'|"([^"]+)"|`([^`]+)`/g)].map(
      ([, single, double, template]) => single ?? double ?? template,
    )
    if (parts.some(posix.isAbsolute)) return true
    const ref = posix.join(...parts).replace(/\/$/, '')
    if (ref === '.' || matches(ref)) return true
  }
  return false
}

function testReferences(path: string): boolean {
  const dir = join(root, 'scripts/kit')
  const tests = readdirSync(dir).filter(
    (name) => /^test-.*\.(sh|ts|mjs|cjs)$/.test(name) || /\.test\.(ts|mjs|cjs)$/.test(name),
  )
  return tests.some((name) => {
    const text = readFileSync(join(dir, name), 'utf8')
    if (name !== 'select-tooling.test.ts' && path.includes('/') && text.includes(path)) return true
    const refs = text.matchAll(
      /(?:\$\{(?:ROOT|REPO_ROOT)\}|\$(?:ROOT|REPO_ROOT))\/([A-Za-z0-9_.@/-]+)/g,
    )
    const matches = (ref: string) => path === ref || path.startsWith(`${ref}/`)
    for (const [, ref] of refs) if (matches(ref.replace(/\/$/, ''))) return true
    return checkoutReferences(text, matches)
  })
}

export function quoteReasonValue(value: string): string {
  // The legacy Actions runner command parser looks for ##[ anywhere on a log line.
  return JSON.stringify(value).replaceAll('#', '\\u0023')
}

function exceptionsFile(): string {
  const zones = JSON.parse(readFileSync(join(root, 'config/kit/zero-edit-zones.json'), 'utf8'))
  return zones.exceptions_file || 'config/product/zero-edit-exceptions.json'
}

function productExceptionReason(): string | undefined {
  const path = join(root, exceptionsFile())
  if (!existsSync(path)) return
  const doc = JSON.parse(readFileSync(path, 'utf8'))
  if (doc.version !== 1 || !Array.isArray(doc.exceptions))
    throw new Error('invalid product exceptions')
  let firstMatch: string | undefined
  for (const entry of doc.exceptions as unknown[]) {
    if (!entry || typeof entry !== 'object' || !('path' in entry) || typeof entry.path !== 'string')
      throw new Error('invalid product exception path')
    const value = entry.path
    if (
      !value ||
      value.startsWith('/') ||
      value.split('/').some((p) => !p || p === '.' || p === '..')
    )
      throw new Error('invalid product exception path')
    if (
      isToolingInput(value) ||
      /^apps(?:\/[^/]+(?:\/package\.json)?)?$/.test(value) ||
      prefixes.some((p) => p.startsWith(`${value}/`)) ||
      files.some((p) => p.startsWith(`${value}/`)) ||
      testReferences(value)
    )
      firstMatch ??= value
  }
  if (firstMatch !== undefined)
    return `zero-edit exception covers tooling: ${quoteReasonValue(firstMatch)}`
}

export function productPushReason(paths: string[]): string | undefined {
  const zones = JSON.parse(readFileSync(join(root, 'config/kit/zero-edit-zones.json'), 'utf8'))
  if (!Array.isArray(zones.protected_prefixes)) throw new Error('invalid protected prefixes')
  const exception = productExceptionReason()
  if (exception !== undefined) return exception
  for (const path of paths) {
    if (path === 'config/product/inheritance.json' || path === zones.exceptions_file) continue
    if (zones.protected_prefixes.some((prefix: string) => path.startsWith(prefix)))
      return `protected Kit prefix: ${quoteReasonValue(path)}`
    const tooling = toolingPathReason(path)
    if (tooling !== undefined) return tooling
    if (!(/^apps\/[^/]+\/src\//.test(path) || path.startsWith('docs/product/')))
      return `outside apps/*/src/ and docs/product/: ${quoteReasonValue(path)}`
  }
}

export function documentaryPath(path: string): boolean {
  return path === 'README.md' || path === 'docs/kit' || path.startsWith('docs/kit/')
}

function toolingPathReason(path: string): string | undefined {
  if (documentaryPath(path)) return
  if (isToolingInput(path)) return `tooling input: ${quoteReasonValue(path)}`
  if (testReferences(path)) return `tooling self-test reference: ${quoteReasonValue(path)}`
}

export function kitReason(paths: string[]): string | undefined {
  for (const path of paths) {
    const reason = toolingPathReason(path)
    if (reason !== undefined) return reason
  }
}

// The Product files that a tooling self-test reads in the live checkout (ADR-0024 D5).
const productInputs = [
  'config/product/inheritance.json',
  OMISSION_FILE,
  'config/product/coverage-order.txt',
  'config/product/coverage-partitions.txt',
  'config/product/coverage-file-weights.json',
]
function manifestObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('invalid manifest object')
  return value as Record<string, unknown>
}

function manifestStrings(value: unknown): [string, string][] {
  return Object.entries(manifestObject(value)).map(([key, spec]) => {
    if (typeof spec !== 'string') throw new Error('invalid manifest field value')
    return [key, spec]
  })
}

function isBetterAuthDependency([name, spec]: [string, string]) {
  return (
    name === 'better-auth' ||
    name.startsWith('@better-auth/') ||
    /^npm:better-auth(?:@|$)/.test(spec) ||
    /^npm:@better-auth\//.test(spec)
  )
}

const dependencySections = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
]
const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

// Only an ordinary, clean modification of an existing manifest can be narrowed.
function manifestProjection(revision: string, path: string): unknown {
  const entry = git(['ls-tree', '-z', revision, '--', `:(literal)${path}`])
  const blob = /^100(?:644|755) blob ([0-9a-f]{40})\t[^\0]+\0$/.exec(entry)?.[1]
  if (!blob) throw new Error('manifest is not a regular committed file')
  const bytes = execFileSync('git', ['cat-file', 'blob', blob], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const text = strictUtf8.decode(bytes)
  const manifest = manifestObject(JSON.parse(text))
  parsePackageManifest(text) // JSON.parse refuses JSONC, but accepts duplicate keys.
  const protectedFields: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(manifest)) {
    if (key === 'scripts') protectedFields[key] = Object.fromEntries(manifestStrings(value))
    else if (key.startsWith('kitBetterAuth')) protectedFields[key] = value
    else if (dependencySections.includes(key)) {
      const selected = manifestStrings(value).filter(isBetterAuthDependency)
      if (selected.length) protectedFields[key] = Object.fromEntries(selected)
    }
  }
  return protectedFields
}

function manifestChanged(path: string, base: string, head: string): boolean {
  const literal = `:(literal)${path}`
  if (
    !lstatSync(join(root, path)).isFile() ||
    git(['diff', '--name-only', '-z', '--', literal]) ||
    git(['diff', '--cached', '--name-only', '-z', '--', literal]) ||
    git(['diff', '--summary', base, head, '--', literal])
  )
    return true
  const changes = git(['diff', '--name-status', '-z', '--find-renames', base, head, '--']).split(
    '\0',
  )
  for (let i = 0; i < changes.length && changes[i]; ) {
    const status = changes[i++]
    const first = changes[i++]
    const second = /^[RC]/.test(status) ? changes[i++] : undefined
    if ((first === path || second === path) && status !== 'M') return true
  }
  return !isDeepStrictEqual(manifestProjection(base, path), manifestProjection(head, path))
}

// On a Product pull request the lane follows its live inputs: a Kit upgrade or a symlink, any
// path that ADR-0024 D4 does not list as Product-owned, and the Product files that a self-test
// reads.
export function productPullRequestReason(
  paths: string[],
  base: string,
  head: string,
): string | undefined {
  if (keepsFullSelection(root, base, head)) return `Kit upgrade or symlink (${base}..${head})`
  const exception = productExceptionReason()
  if (exception !== undefined) return exception
  const kitApps = kitAppPrefixes(root)
  const exceptions = exceptionsFile()
  const apps = new Map<string, boolean>()
  const isProductApp = (workspace: string) => {
    const owned =
      apps.get(workspace) ??
      (hasAppManifestAt(root, head, workspace) || hasAppManifestAt(root, base, workspace))
    apps.set(workspace, owned)
    return owned
  }
  for (const path of paths) {
    if (!productOwnedPath(path, kitApps, isProductApp))
      return `not Product-owned: ${quoteReasonValue(path)}`
    if (productInputs.includes(path)) return `Product self-test input: ${quoteReasonValue(path)}`
    if (path === exceptions) return `zero-edit exceptions file: ${quoteReasonValue(path)}`
    if (/^apps\/[^/]+\/package\.json$/.test(path) && manifestChanged(path, base, head))
      return `Product App manifest: ${quoteReasonValue(path)}`
    if (testReferences(path)) return `tooling self-test reference: ${quoteReasonValue(path)}`
  }
}
