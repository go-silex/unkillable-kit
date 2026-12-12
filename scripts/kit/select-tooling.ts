import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, posix, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { parsePackageManifest } from './lib/jsonc-strict'
import { OMISSION_FILE } from './lib/kit-apps.ts'
import {
  committedPaths,
  hasAppManifestAt,
  keepsFullSelection,
  productOwnedPath,
  pullRequestCheckout,
} from './root-gate-ci-context'
import { kitAppPrefixes } from './root-gate-enrollment'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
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
export function isToolingInput(path: string): boolean {
  if (path === 'config/kit/doc-hygiene-baseline.json') return false
  return files.includes(path) || prefixes.some((p) => path === p.slice(0, -1) || path.startsWith(p))
}

function git(args: string[]): string {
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

function quoteReasonValue(value: string): string {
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

function productPushReason(paths: string[]): string | undefined {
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

function documentaryPath(path: string): boolean {
  return (
    path === 'README.md' ||
    path === 'docs/kit' ||
    path.startsWith('docs/kit/') ||
    path === 'config/kit/doc-hygiene-baseline.json'
  )
}

function toolingPathReason(path: string): string | undefined {
  if (documentaryPath(path)) return
  if (isToolingInput(path)) return `tooling input: ${quoteReasonValue(path)}`
  if (testReferences(path)) return `tooling self-test reference: ${quoteReasonValue(path)}`
}

function kitReason(paths: string[]): string | undefined {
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
  'config/product/coverage-isolation.txt',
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
function productPullRequestReason(paths: string[], base: string, head: string): string | undefined {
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

function parseArgs(args: string[]) {
  let base = ''
  let head = ''
  let mainPush = false
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--kit-main-push' && !mainPush) mainPush = true
    else if (args[i] === '--base' && !base && args[i + 1]) base = args[++i]
    else if (args[i] === '--head' && !head && args[i + 1]) head = args[++i]
    else throw new Error('invalid arguments')
  }
  return { base, head, mainPush }
}

// GitHub checks a pull request on its merge checkout; an advanced base keeps the lane.
function pullRequestOf(base: string, head: string) {
  const pr = pullRequestCheckout(root)
  if (pr && (base !== pr.base || head !== pr.checkout))
    throw new Error('tooling revisions do not match pull-request checkout')
  return pr
}

// Explicit revisions are full commit SHAs; without them a branch checkout is compared with the
// default remote branch.
function mergeRange(base: string, head: string) {
  if (Boolean(base) !== Boolean(head)) throw new Error('base and head must be supplied together')
  if (base && !(/^[0-9a-f]{40}$/.test(base) && /^[0-9a-f]{40}$/.test(head)))
    throw new Error('explicit revisions must be full commit SHAs')
  if (git(['rev-parse', '--is-shallow-repository']).trim() !== 'false')
    throw new Error('shallow repository')
  if (!base) git(['symbolic-ref', '--quiet', 'HEAD'])
  base ||= git(['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']).trim()
  head ||= 'HEAD'
  const baseSha = git(['rev-parse', '--verify', '--end-of-options', `${base}^{commit}`]).trim()
  const headSha = git(['rev-parse', '--verify', '--end-of-options', `${head}^{commit}`]).trim()
  if (headSha !== git(['rev-parse', '--verify', 'HEAD^{commit}']).trim())
    throw new Error('head does not match checkout')
  const mergeBase = git(['merge-base', baseSha, headSha]).trim()
  if (!mergeBase) throw new Error('missing merge base')
  return { mergeBase, headSha }
}

type RunSelection = { run: true; reason: string }
type Selection =
  | RunSelection
  | { run: false; pathsChecked: number; push?: { updates: number; bases: number } }

// A pre-push selection covers the branch of an open pull request (selectPush).
function select(args: string[], prePush = false): Selection {
  const { base, head, mainPush } = parseArgs(args)
  const pr = pullRequestOf(base, head)
  if (pr?.baseAdvanced)
    return { run: true, reason: `pull-request base advanced past event base ${pr.base}` }
  git(['rev-parse', '--git-dir'])
  const identity = execFileSync(
    process.execPath,
    [
      '--no-env-file',
      `--config=${join(root, 'config/kit/bunfig.gates.toml')}`,
      join(root, 'scripts/kit/resolve-tree-identity.ts'),
    ],
    {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ROOT: root, EXTRACT_MODE: '', EXTRACT_HARNESS_SENTINEL: '' },
    },
  ).trim()
  const product = /^mode=product identity=/.test(identity)
  if (!/^mode=(?:product|kit) identity=/.test(identity)) throw new Error('unknown tree identity')
  if (mainPush && !product)
    return { run: true, reason: `Kit push to ${quoteReasonValue('refs/heads/main')}` }
  const { mergeBase, headSha } = mergeRange(base, head)
  const paths = [
    ...committedPaths(root, mergeBase, headSha),
    ...git(['diff', '--no-renames', '--name-only', '-z', 'HEAD', '--']).split('\0'),
    ...git(['ls-files', '--others', '--exclude-standard', '-z']).split('\0'),
  ].filter(Boolean)
  const reason = !product
    ? kitReason(paths)
    : pr || prePush
      ? productPullRequestReason(paths, mergeBase, headSha)
      : productPushReason(paths)
  return reason !== undefined ? { run: true, reason } : { run: false, pathsChecked: paths.length }
}

class NonHeadPush extends Error {}

function parsePushUpdates(input: string): string[][] {
  const lines = input.trim().split('\n').filter(Boolean)
  if (lines.length === 0) throw new Error('missing push updates')
  const updates: string[][] = []
  const checkout = git(['rev-parse', '--verify', 'HEAD^{commit}']).trim()
  for (const line of lines) {
    const parts = line.split(' ')
    if (
      parts.length !== 4 ||
      !parts[0] ||
      !parts[2].startsWith('refs/') ||
      !/^[0-9a-f]{40}$/.test(parts[1]) ||
      !/^[0-9a-f]{40}$/.test(parts[3])
    )
      throw new Error('malformed push update')
    const local = parts[1]
    if (!/^0{40}$/.test(local) && local !== checkout) {
      // For annotated tags Git sends the tag object ID, not its commit ID.
      let commit: string
      try {
        commit = git(['rev-parse', '--verify', '--end-of-options', `${local}^{commit}`]).trim()
      } catch {
        throw new NonHeadPush('pushed object does not resolve to a commit')
      }
      if (commit !== checkout) throw new NonHeadPush('pushed commit is not the checked-out HEAD')
    }
    updates.push(parts)
  }
  return updates
}

function advertisedHeads(remote: string): Map<string, string> {
  const originUrls = git(['remote', 'get-url', '--push', '--all', 'origin']).trim().split('\n')
  if (originUrls.length !== 1 || (remote !== 'origin' && remote !== originUrls[0]))
    throw new Error('unknown push target')
  const result = git(['ls-remote', '--heads', remote])
  const heads = new Map<string, string>()
  for (const line of result.split('\n').filter(Boolean)) {
    const match = /^([0-9a-f]{40})\t(refs\/heads\/[^\s]+)$/.exec(line)
    if (!match || heads.has(match[2])) throw new Error('invalid remote heads')
    heads.set(match[2], match[1])
  }
  if (!heads.has('refs/heads/main')) throw new Error('remote main missing')
  return heads
}

function provePullRequest(
  remoteName: string,
  source: string,
  sha: string,
  heads: Map<string, string>,
): void {
  if (!source.startsWith('refs/heads/')) throw new Error('push source is not a branch')
  const url = git(['remote', 'get-url', '--push', remoteName]).trim()
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:)([^/]+\/[^/]+?)(?:\.git)?$/.exec(url)
  if (!match) throw new Error('unknown GitHub push target')
  const repository = match[1]
  const owner = repository.split('/')[0]
  const branch = source.slice('refs/heads/'.length)
  const response = execFileSync(
    'gh',
    [
      'api',
      '--method',
      'GET',
      `repos/${repository}/pulls`,
      '-f',
      'state=open',
      '-f',
      `head=${owner}:${branch}`,
      '-f',
      'per_page=100',
    ],
    { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  )
  const prs = JSON.parse(response)
  if (!Array.isArray(prs) || prs.length !== 1) throw new Error('PR target is ambiguous')
  const pr = prs[0]
  if (
    pr.head?.sha !== sha ||
    pr.head?.ref !== branch ||
    pr.head?.repo?.full_name !== repository ||
    pr.base?.repo?.full_name !== repository ||
    !['main', 'staging'].includes(pr.base?.ref) ||
    pr.base?.sha !== heads.get(`refs/heads/${pr.base?.ref}`)
  )
    throw new Error('PR target is unproven')
}

function pushRefReason(destination: string, deleted: boolean): string {
  const action = deleted
    ? 'deleted ref'
    : destination.startsWith('refs/heads/')
      ? 'new branch'
      : 'new ref'
  return `${action}: ${quoteReasonValue(destination)}`
}

function selectPushBase(base: string, local: string, destination: string): Selection {
  git(['merge-base', '--is-ancestor', base, local])
  const args = ['--base', base, '--head', local]
  if (destination === 'refs/heads/main') args.push('--kit-main-push')
  return select(args, true)
}

function selectPush(input: string, remoteName: string): Selection {
  const updates = parsePushUpdates(input)
  const heads = advertisedHeads(remoteName)
  const bases = [heads.get('refs/heads/main'), heads.get('refs/heads/staging')].filter(
    (base): base is string => Boolean(base),
  )
  let firstRun: RunSelection | undefined
  let pathsChecked = 0
  let basesChecked = 0
  for (const [, local, destination, remote] of updates) {
    const deleted = /^0{40}$/.test(local)
    if (deleted || /^0{40}$/.test(remote)) {
      firstRun ??= { run: true, reason: pushRefReason(destination, deleted) }
      continue
    }
    if (heads.get(destination) !== remote) throw new Error('push destination changed')
    provePullRequest(remoteName, destination, remote, heads)
    for (const base of [remote, ...bases]) {
      // Keep checking later comparisons and updates even after selection: they can still fail.
      const selection = selectPushBase(base, local, destination)
      if (selection.run) firstRun ??= selection
      else if (!firstRun) {
        pathsChecked += selection.pathsChecked
        basesChecked++
      }
    }
  }
  return (
    firstRun ?? { run: false, pathsChecked, push: { updates: updates.length, bases: basesChecked } }
  )
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2)
    const selection =
      args.length === 2 && args[0] === '--pre-push'
        ? selectPush(readFileSync(0, 'utf8'), args[1])
        : select(args)
    const { run } = selection
    const decision = `tooling lane: ${run ? 'run' : 'skip'}`
    const reason = selection.run
      ? selection.reason
      : `no matching changed paths; checked ${selection.pathsChecked} path(s)${selection.push ? ` across ${selection.push.updates} update(s) and ${selection.push.bases} base comparison(s)` : ''}`
    console.error(`${decision} (${reason})`)
    // Callers skip the lane only on this line, alone on stdout, with status 3: Bun ends a
    // script that cannot load with 1.
    console.log(decision)
    process.exitCode = run ? 0 : 3
  } catch (error) {
    if (error instanceof NonHeadPush) {
      console.error(`tooling lane: refusing push (${error.message})`)
      process.exitCode = 2
    } else {
      console.error(
        `tooling lane: run (selection failed: ${error instanceof Error ? error.message : String(error)})`,
      )
      process.exitCode = 0
    }
  }
}
