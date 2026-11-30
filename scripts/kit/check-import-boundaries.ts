#!/usr/bin/env bun
/**
 * import-boundary — static layer gate for monorepo Chemin A (ADR-0001).
 *
 * Proves (CP-IMPORT):
 *   R1/R2 packages ↛ apps (workspace name or relative)
 *   R3 example-web ↛ example-api src
 *   R4 example-web ↛ cloudflare:workers (and WORKER_BAR_IMPORTS)
 *   R5 non-SPA apps (example-api and apps/* except *-web) ↛ @kit/auth/react
 *       (SPA password forms: example-web and apps/*-web may import)
 *   R6 hosted authority internals are private; the MCP shell imports the dispatch subpath only
 *      test code (*.test.*, *.spec.*, *.test-support.*) may import hosted authority;
 *      production code cannot import *.test-support.* (even with an exemption)
 *      R6 follows exact and wildcard workspace package.json exports for test-support targets
 *   R7 Package code, tests and fixtures included, names no Kit App by literal path
 *      (`apps/<name>` of config/kit/zero-edit-zones.json); comments count, nothing exempts it
 *   every rule reads each file under packages/ and apps/ that Git tracks, that HEAD holds or
 *      that Git would track, whatever its directories are named; a listed directory link is
 *      walked; a directory named like tool output or dependencies is never walked
 *   exemptions require reason; invalid config → exit 2
 *
 * Does NOT prove: runtime/DI purity, non-literal dynamic imports, App paths built at runtime
 * (R7), full tsconfig alias graph, product-owned graphs, R5 routes↛repos, an untracked file that
 * an ignore rule covers (nothing commits it), a directory link or submodule named like tool
 * output or dependencies, or the directories so named inside one.
 *
 * Env: IMPORT_BOUNDARY_ROOT — override monorepo root (self-test harness).
 * Exit: 0 clean · 1 violations · 2 bad exemptions config, zones or file listing (no Git work
 * tree, or a root below the top of one)
 */
import { type SpawnSyncReturns, spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, realpathSync, type Stats, statSync } from 'node:fs'
import { basename, dirname, join, normalize, posix, relative, resolve, sep } from 'node:path'
import { kitAppNames, LEFTOVER_DIRECTORIES } from './lib/kit-apps'

/** Never walked: tool output, dependencies and Git metadata. */
const NOT_SOURCE_DIRS = new Set(['.git', ...LEFTOVER_DIRECTORIES])

// Harness override for self-test temp trees (scripts run outside Turbo task graph).
const ROOT = resolve(process.env.IMPORT_BOUNDARY_ROOT ?? join(import.meta.dirname, '../..'))

const SOURCE_EXT = new Set(['.ts', '.tsx', '.js', '.mjs', '.cts', '.mts'])
// R7 also reads the helpers a Package test can load (ADR-0027 D9).
const CODE_EXT = new Set([...SOURCE_EXT, '.cjs', '.jsx'])
// A network URL names no checkout file; a `file:` URL is read as the path it holds. A bounded
// scheme keeps the scan linear on long lines.
const NETWORK_URL = /\b(?!file:)[a-z][a-z0-9+.-]{0,31}:\/\/[^\s'"`]*/gi

/** Bare specifiers forbidden under apps/example-web (R4). */
const WORKER_BAR_IMPORTS = new Set(['cloudflare:workers', 'cloudflare:email'])

const KIT_EXEMPTIONS_REL = join('config', 'kit', 'import-boundary-exemptions.txt')
const PRODUCT_EXEMPTIONS_REL = join('config', 'product', 'import-boundary-exemptions.txt')
const ZONES_REL = join('config', 'kit', 'zero-edit-zones.json')

type Zone = 'package' | 'example-web' | 'example-api' | 'other-app' | 'outside'

type WorkspaceEntry = { name: string; absDir: string; zone: Zone; exports: unknown }

type ImportHit = {
  file: string
  line: number
  specifier: string
}

type Violation = ImportHit & { rule: string }

function isSourceFile(name: string): boolean {
  if (name.endsWith('.d.ts')) return false
  if (/\.(test|spec)\.(ts|tsx|js|mjs|cts|mts)$/.test(name)) return false
  const dot = name.lastIndexOf('.')
  if (dot < 0) return false
  return SOURCE_EXT.has(name.slice(dot))
}

/** R7 reads every Package code file: a test or fixture may not reach an omittable Kit App either. */
function isCodeFile(name: string): boolean {
  const dot = name.lastIndexOf('.')
  return dot >= 0 && CODE_EXT.has(name.slice(dot))
}

function git(root: string, args: string[]): SpawnSyncReturns<string> {
  return spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
}

function gitFailure(root: string, args: string[], result: SpawnSyncReturns<string>): string {
  const reason = result.error ? result.error.message : result.stderr.trim()
  return `git ${args.join(' ')} failed in ${root}: ${reason}`
}

/**
 * The files every rule reads: each one under `packages/` and `apps/` that Git tracks, that HEAD
 * holds (a staged removal is not pushed) or that Git would track, whatever its directories are
 * named. Generated output is what the ignore rules keep untracked; a tracked file is source even
 * under an ignored name. Git runs with the gate's environment, as the other gate scanners do
 * (`gateEnv` keeps the checkout's Git config).
 */
function checkoutFiles(root: string): { files: string[] } | { error: string } {
  const prefixArgs = ['rev-parse', '--show-prefix']
  const prefix = git(root, prefixArgs)
  if (prefix.error || prefix.status !== 0) return { error: gitFailure(root, prefixArgs, prefix) }
  // Below the top, the enclosing checkout's index and ignore rules would decide.
  if (prefix.stdout.trim()) return { error: `${root} is not the top of its Git work tree` }
  const born = git(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{tree}']).status === 0
  const listArgs = ['ls-files', '-z', '--cached', '--others', '--exclude-standard']
  if (born) listArgs.push('--with-tree=HEAD')
  listArgs.push('--', 'packages', 'apps')
  const listed = git(root, listArgs)
  if (listed.error || listed.status !== 0) return { error: gitFailure(root, listArgs, listed) }
  const files = new Set<string>()
  for (const path of listed.stdout.split('\0')) if (path) addListed(join(root, path), files)
  return { files: [...files] }
}

/**
 * A listed directory (a link to one, or a submodule) is walked as a whole, except the directories
 * named like tool output or dependencies: Git lists a link to one even where `dist/` is ignored.
 */
function addListed(abs: string, files: Set<string>): void {
  let st: Stats
  try {
    st = statSync(abs)
  } catch {
    return // deleted from the working tree, or a dangling link
  }
  if (st.isFile()) files.add(abs)
  if (!st.isDirectory() || NOT_SOURCE_DIRS.has(basename(abs))) return
  let entries: string[]
  try {
    entries = readdirSync(abs)
  } catch {
    return
  }
  for (const ent of entries) addListed(join(abs, ent), files)
}

/**
 * R7: a literal path into `apps/<kit app>` (ADR-0027 D9): after normalization it starts at the Kit
 * root, directly, after `/` or `../` steps, or after the checkout's absolute path. So `apps//x`,
 * `apps/./x`, `apps/y/../x` and `../../apps/x` name `apps/x`; a network URL or a Package-local
 * `./fixtures/apps/x` does not. Lexical: a path built at runtime or escaped escapes it.
 */
function kitAppPathViolations(root: string, kitApps: string[], listed: string[]): Violation[] {
  const names = kitApps.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
  const kitApp = new RegExp(`^(?:/|(?:\\.\\./)*)(apps/(?:${names}))(?:/|$)`)
  const checkout = `${realpathSync(root).split(sep).join('/')}/`
  const kitAppIn = (text: string): string | undefined => {
    for (const [run] of text.replace(NETWORK_URL, ' ').matchAll(/[\w./-]+/g)) {
      if (!run.includes('apps/')) continue
      const path = posix.normalize(run)
      const hit = kitApp.exec(path.startsWith(checkout) ? path.slice(checkout.length) : path)?.[1]
      if (hit) return hit
    }
  }
  const violations: Violation[] = []
  for (const abs of listed) {
    const file = relPosix(root, abs)
    if (!(file.startsWith('packages/') && isCodeFile(basename(abs)))) continue
    readFileSync(abs, 'utf8')
      .split('\n')
      .forEach((text, i) => {
        const hit = kitAppIn(text)
        if (hit) violations.push({ file, line: i + 1, specifier: hit, rule: 'R7' })
      })
  }
  return violations
}

function loadPackageManifest(pkgJsonPath: string): { name: string; exports: unknown } | null {
  try {
    const raw = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as {
      name?: unknown
      exports?: unknown
    }
    return typeof raw?.name === 'string' && raw.name.length > 0
      ? { name: raw.name, exports: raw.exports }
      : null
  } catch {
    return null
  }
}

function zoneForAppDir(dirName: string): Zone {
  if (dirName === 'example-web') return 'example-web'
  if (dirName === 'example-api') return 'example-api'
  return 'other-app'
}
function pushWorkspaceDirs(
  entries: WorkspaceEntry[],
  parent: string,
  zoneOf: (dirName: string) => Zone,
): void {
  if (!existsSync(parent)) return
  for (const dir of readdirSync(parent)) {
    const absDir = join(parent, dir)
    if (!statSync(absDir).isDirectory()) continue
    const manifest = loadPackageManifest(join(absDir, 'package.json'))
    if (manifest) entries.push({ ...manifest, absDir, zone: zoneOf(dir) })
  }
}

function loadWorkspaceMap(root: string): WorkspaceEntry[] {
  const entries: WorkspaceEntry[] = []
  pushWorkspaceDirs(entries, join(root, 'packages'), () => 'package')
  pushWorkspaceDirs(entries, join(root, 'apps'), zoneForAppDir)
  // Longest name first for subpath prefix match.
  entries.sort((a, b) => b.name.length - a.name.length)
  return entries
}

function zoneOfPath(absPath: string, root: string): Zone {
  const rel = relative(root, absPath).split(sep).join('/')
  if (rel.startsWith('packages/') || rel === 'packages') return 'package'
  if (rel.startsWith('apps/example-web/') || rel === 'apps/example-web') return 'example-web'
  if (rel.startsWith('apps/example-api/') || rel === 'apps/example-api') return 'example-api'
  if (rel.startsWith('apps/') || rel === 'apps') return 'other-app'
  return 'outside'
}

/**
 * Strip line and block comments so regex extractors do not treat prose as imports.
 * Does not fully parse strings (template literals with nested quotes remain best-effort).
 */
type CommentScan = { source: string; out: string; i: number }

function skipLineComment(s: CommentScan): void {
  s.out += ' '
  s.i += 2
  while (s.i < s.source.length && s.source[s.i] !== '\n') {
    s.out += ' '
    s.i++
  }
}

function skipBlockComment(s: CommentScan): void {
  s.out += '  '
  s.i += 2
  while (s.i < s.source.length && !(s.source[s.i] === '*' && s.source[s.i + 1] === '/')) {
    s.out += s.source[s.i] === '\n' ? '\n' : ' '
    s.i++
  }
  if (s.i < s.source.length) {
    s.out += '  '
    s.i += 2
  }
}

function copyQuotedLiteral(s: CommentScan, quote: "'" | '"'): void {
  s.out += quote
  s.i++
  while (s.i < s.source.length) {
    s.out += s.source[s.i]
    if (s.source[s.i] === '\\' && s.i + 1 < s.source.length) {
      s.out += s.source[s.i + 1]
      s.i += 2
      continue
    }
    if (s.source[s.i] === quote) {
      s.i++
      break
    }
    s.i++
  }
}

function stripComments(source: string): string {
  const s: CommentScan = { source, out: '', i: 0 }
  while (s.i < source.length) {
    const c = source[s.i]
    const n = source[s.i + 1]
    if (c === '/' && n === '/') {
      skipLineComment(s)
      continue
    }
    if (c === '/' && n === '*') {
      skipBlockComment(s)
      continue
    }
    if (c === "'" || c === '"') {
      copyQuotedLiteral(s, c)
      continue
    }
    s.out += c
    s.i++
  }
  return s.out
}

/** Drop Vite-style query/hash so `@kit/example-api?raw` still maps to workspace. */
function stripSpecifierSuffix(specifier: string): string {
  const q = specifier.indexOf('?')
  const h = specifier.indexOf('#')
  let end = specifier.length
  if (q >= 0) end = Math.min(end, q)
  if (h >= 0) end = Math.min(end, h)
  return specifier.slice(0, end)
}

/** True if `index` sits inside a single- or double-quoted string on `line`. */
function isInsideQuotes(line: string, index: number): boolean {
  let inS = false
  let inD = false
  let esc = false
  for (let i = 0; i < index; i++) {
    const c = line[i]
    if (esc) {
      esc = false
      continue
    }
    if ((inS || inD) && c === '\\') {
      esc = true
      continue
    }
    if (!inD && c === "'") inS = !inS
    else if (!inS && c === '"') inD = !inD
  }
  return inS || inD
}

/** Extract static import/export/require string literals (line best-effort). */
function extractImports(content: string, file: string): ImportHit[] {
  const hits: ImportHit[] = []
  // Comment-stripped so "// import from '@kit/…'" is not an edge; newlines preserved for line nos.
  const scan = stripComments(content)
  // from '…' / from "…" (import and export … from)
  const fromRe = /\bfrom\s+['"]([^'"]+)['"]/g
  // side-effect import '…'
  const sideRe = /\bimport\s+['"]([^'"]+)['"]/g
  // require('…') / import('…')
  const callRe = /\b(?:require|import)\s*\(\s*['"]([^'"]+)['"]\s*\)/g

  const lines = scan.split('\n')
  const pushOnLine = (line: string, lineNo: number, re: RegExp) => {
    re.lastIndex = 0
    while (true) {
      const m = re.exec(line)
      if (m === null) break
      if (isInsideQuotes(line, m.index)) continue
      hits.push({ file, line: lineNo, specifier: m[1] })
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const lineNo = i + 1
    pushOnLine(line, lineNo, fromRe)
    pushOnLine(line, lineNo, sideRe)
    pushOnLine(line, lineNo, callRe)
  }
  return hits
}

type ResolveResult =
  | { kind: 'workspace'; entry: WorkspaceEntry; absPath: string }
  | { kind: 'relative'; absPath: string }
  | { kind: 'bare'; specifier: string }
  | { kind: 'unresolved' }

function resolveSpecifier(
  specifier: string,
  importerAbs: string,
  workspace: WorkspaceEntry[],
): ResolveResult {
  // Relative only (./ ../). Absolute FS paths (/…) are not kit import style — bare/unresolved.
  if (specifier.startsWith('.')) {
    const absPath = normalize(resolve(dirname(importerAbs), specifier))
    return { kind: 'relative', absPath }
  }

  const bare = stripSpecifierSuffix(specifier)

  for (const entry of workspace) {
    if (bare === entry.name || bare.startsWith(`${entry.name}/`)) {
      const rest = bare === entry.name ? '' : bare.slice(entry.name.length + 1)
      const absPath = rest ? join(entry.absDir, rest) : entry.absDir
      return { kind: 'workspace', entry, absPath }
    }
  }

  return { kind: 'bare', specifier: bare }
}

type ExemptionsLoad = { ok: true; paths: Set<string> } | { ok: false; errors: string[] }

function productPathCanonical(p: string): boolean {
  if (p.startsWith('/') || p.startsWith('./')) return false
  return p.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
}

function productAppOk(p: string): boolean {
  if (!productPathCanonical(p)) return false
  const m = /^apps\/([^/]+)-(api|web|mcp)\//.exec(p)
  if (!m) return false
  const name = m[1]
  const suffix = m[2]
  if (!name || name === 'example') return false
  if (`${name}-${suffix}` === 'mcp-example') return false
  return true
}
function productExemptionError(
  rel: string,
  lineNo: number,
  norm: string,
  opts: { kitPaths: Set<string> },
  paths: Set<string>,
): string | null {
  if (/[*?[]/.test(norm)) return `${rel}:${lineNo}: ${norm} — wildcard product exemption`
  if (!productPathCanonical(norm)) return `${rel}:${lineNo}: ${norm} — non-canonical`
  if (!productAppOk(norm)) return `${rel}:${lineNo}: ${norm} — not a product-app path`
  if (opts.kitPaths.has(norm)) return `${rel}:${lineNo}: ${norm} — duplicate vs kit`
  if (paths.has(norm)) return `${rel}:${lineNo}: ${norm} — duplicate`
  return null
}

function parseExemptionLine(
  rel: string,
  lineNo: number,
  trimmed: string,
  opts: { product: boolean; kitPaths: Set<string> },
  paths: Set<string>,
): string | null {
  const hash = trimmed.indexOf('#')
  if (hash < 0) return `${rel}:${lineNo}: missing reason after #`
  const filePart = trimmed.slice(0, hash).trim()
  const reason = trimmed.slice(hash + 1).trim()
  if (!filePart) return `${rel}:${lineNo}: empty path before #`
  if (!reason) return `${rel}:${lineNo}: empty reason after #`
  const norm = filePart.split(sep).join('/')
  if (opts.product) {
    const err = productExemptionError(rel, lineNo, norm, opts, paths)
    if (err) return err
  }
  paths.add(norm)
  return null
}

function parseExemptionFile(
  root: string,
  rel: string,
  opts: { product: boolean; kitPaths: Set<string> },
): ExemptionsLoad {
  const path = join(root, rel)
  if (!existsSync(path)) {
    return { ok: true, paths: new Set() }
  }
  const paths = new Set<string>()
  const errors: string[] = []
  const lines = readFileSync(path, 'utf8').split('\n')
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    const err = parseExemptionLine(rel, i + 1, trimmed, opts, paths)
    if (err) errors.push(err)
  }
  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, paths }
}

function loadExemptions(root: string): ExemptionsLoad {
  const kit = parseExemptionFile(root, KIT_EXEMPTIONS_REL, {
    product: false,
    kitPaths: new Set(),
  })
  if (!kit.ok) return kit
  const product = parseExemptionFile(root, PRODUCT_EXEMPTIONS_REL, {
    product: true,
    kitPaths: kit.paths,
  })
  if (!product.ok) return product
  return { ok: true, paths: new Set([...kit.paths, ...product.paths]) }
}

function relPosix(root: string, abs: string): string {
  return relative(root, abs).split(sep).join('/')
}

function targetUnderApps(absPath: string, root: string, workspace: WorkspaceEntry[]): boolean {
  const z = zoneOfPath(absPath, root)
  if (z === 'example-web' || z === 'example-api' || z === 'other-app') return true
  // Workspace entry rooted under apps/
  for (const e of workspace) {
    if (e.zone === 'package') continue
    const rootSlash = e.absDir.endsWith(sep) ? e.absDir : e.absDir + sep
    if (absPath === e.absDir || absPath.startsWith(rootSlash)) return true
  }
  return false
}

function targetUnderExampleApi(
  absPath: string,
  root: string,
  workspace: WorkspaceEntry[],
): boolean {
  if (zoneOfPath(absPath, root) === 'example-api') return true
  for (const e of workspace) {
    if (e.zone !== 'example-api') continue
    const rootSlash = e.absDir.endsWith(sep) ? e.absDir : e.absDir + sep
    if (absPath === e.absDir || absPath.startsWith(rootSlash)) return true
  }
  return false
}
function authReactViolation(
  hit: ImportHit,
  importerZone: Zone,
  specBare: string,
): Violation | null {
  // hit.file is already posix-relative from scanRoot. Allowlist SPA web so
  // unnamed Workers / mcp-example stay fail-closed (not a *-api denylist).
  const isProductSpa = /^apps\/[^/]+-web\//.test(hit.file)
  if (importerZone !== 'example-api' && importerZone !== 'other-app') return null
  if (isProductSpa) return null
  if (specBare !== '@kit/auth/react' && !specBare.startsWith('@kit/auth/react/')) return null
  return { ...hit, rule: 'R5' }
}

function resolvedAbsTarget(resolved: ResolveResult): string | null {
  if (resolved.kind === 'workspace' || resolved.kind === 'relative') return resolved.absPath
  return null
}

const R6_TEST_IMPORTER = /\.(?:test|spec|test-support)\.[cm]?[jt]sx?$/
const R6_TEST_SUPPORT_TARGET = /\.test-support(?:\.[cm]?[jt]sx?)?$/

function hasTestSupportTarget(target: unknown, match?: string): boolean {
  if (typeof target === 'string') {
    return R6_TEST_SUPPORT_TARGET.test(
      match === undefined ? target : target.replaceAll('*', () => match),
    )
  }
  if (target === null || typeof target !== 'object') return false
  return Object.values(target).some((value) => hasTestSupportTarget(value, match))
}

function patternExportsTestSupport(map: Record<string, unknown>, subpath: string): boolean {
  let bestKey = ''
  let bestStar = -1
  for (const key in map) {
    if (!key.startsWith('./')) continue
    const star = key.indexOf('*')
    if (star < 0 || key.indexOf('*', star + 1) !== -1 || subpath.length < key.length) continue
    // Node prefers the longest prefix, then the longest key (most specific suffix).
    if (star < bestStar || (star === bestStar && key.length <= bestKey.length)) continue
    if (!(subpath.startsWith(key.slice(0, star)) && subpath.endsWith(key.slice(star + 1)))) continue
    bestKey = key
    bestStar = star
  }
  if (bestStar === -1) return false
  const suffixLength = bestKey.length - bestStar - 1
  const match = subpath.slice(bestStar, subpath.length - suffixLength)
  return hasTestSupportTarget(map[bestKey], match)
}

function workspaceExportsTestSupport(entry: WorkspaceEntry, specBare: string): boolean {
  const subpath = `.${specBare.slice(entry.name.length)}`
  const exports = entry.exports
  if (exports !== null && typeof exports === 'object' && !Array.isArray(exports)) {
    const map = exports as Record<string, unknown>
    if (Object.hasOwn(map, subpath)) return hasTestSupportTarget(map[subpath])
    if (subpath !== '.') return patternExportsTestSupport(map, subpath)
    if (Object.keys(map).some((key) => key.startsWith('.'))) return false
  }
  // A string or a condition-only object is shorthand for the root export.
  return subpath === '.' && hasTestSupportTarget(exports)
}

function hostedAuthorityViolation(
  hit: ImportHit,
  specBare: string,
  resolved: ResolveResult,
  root: string,
): Violation | null {
  if (R6_TEST_IMPORTER.test(hit.file)) return null
  const absTarget = resolvedAbsTarget(resolved)
  const dispatchPackage =
    specBare === '@kit/auth/hosted-dispatch' || specBare.startsWith('@kit/auth/hosted-dispatch/')
  const target = absTarget && stripSpecifierSuffix(relPosix(root, absTarget))
  if (
    (target && R6_TEST_SUPPORT_TARGET.test(target)) ||
    (resolved.kind === 'workspace' && workspaceExportsTestSupport(resolved.entry, specBare))
  )
    return { ...hit, rule: 'R6' }
  const internal =
    target &&
    /^packages\/auth\/src\/(?:request\/(?:hosted-dispatch|hosted-routes|request-authorization)|snapshot(?:\/hosted-principal)?)(?:\.[cm]?[jt]s)?$/.test(
      target,
    )
  if (!(dispatchPackage || internal)) return null
  if (
    hit.file.startsWith('packages/auth/src/') ||
    (dispatchPackage && hit.file.startsWith('packages/mcp/src/hosted/'))
  )
    return null
  return { ...hit, rule: 'R6' }
}

function classify(
  hit: ImportHit,
  importerZone: Zone,
  resolved: ResolveResult,
  root: string,
  workspace: WorkspaceEntry[],
): Violation | null {
  const specBare = stripSpecifierSuffix(hit.specifier)
  const hosted = hostedAuthorityViolation(hit, specBare, resolved, root)
  if (hosted) return hosted
  if (importerZone === 'example-web' && WORKER_BAR_IMPORTS.has(specBare)) {
    return { ...hit, rule: 'R4' }
  }
  const auth = authReactViolation(hit, importerZone, specBare)
  if (auth) return auth
  if (resolved.kind === 'bare' || resolved.kind === 'unresolved') return null
  const absTarget = resolvedAbsTarget(resolved)
  if (!absTarget) return null
  if (importerZone === 'package' && targetUnderApps(absTarget, root, workspace)) {
    return { ...hit, rule: resolved.kind === 'relative' ? 'R2' : 'R1' }
  }
  if (importerZone === 'example-web' && targetUnderExampleApi(absTarget, root, workspace)) {
    return { ...hit, rule: 'R3' }
  }
  return null
}

function fileImportViolations(
  abs: string,
  root: string,
  workspace: WorkspaceEntry[],
  exempt: Set<string>,
): Violation[] {
  const importerZone = zoneOfPath(abs, root)
  if (importerZone === 'outside') return []
  let content: string
  try {
    content = readFileSync(abs, 'utf8')
  } catch {
    return []
  }
  const rel = relPosix(root, abs)
  const violations: Violation[] = []
  for (const hit of extractImports(content, rel)) {
    const resolved = resolveSpecifier(hit.specifier, abs, workspace)
    const v = classify(hit, importerZone, resolved, root, workspace)
    if (v && (v.rule === 'R6' || !exempt.has(rel))) violations.push(v)
  }
  return violations
}

type ScanResult = {
  violations: Violation[]
  exemptionErrors: string[]
  zonesError: string | null
  listError: string | null
  filesScanned: number
}

export function scanRoot(root: string = ROOT): ScanResult {
  const none: ScanResult = {
    violations: [],
    exemptionErrors: [],
    zonesError: null,
    listError: null,
    filesScanned: 0,
  }
  let kitApps: string[]
  try {
    kitApps = kitAppNames(join(root, ZONES_REL))
  } catch (e) {
    return { ...none, zonesError: `${ZONES_REL}: ${e instanceof Error ? e.message : String(e)}` }
  }
  const workspace = loadWorkspaceMap(root)
  const exemptions = loadExemptions(root)
  if (!exemptions.ok) return { ...none, exemptionErrors: exemptions.errors }
  const listed = checkoutFiles(root)
  if ('error' in listed) return { ...none, listError: listed.error }

  const files = listed.files.filter((abs) => isSourceFile(basename(abs)))
  const violations = kitAppPathViolations(root, kitApps, listed.files)
  for (const abs of files)
    violations.push(...fileImportViolations(abs, root, workspace, exemptions.paths))

  return { ...none, violations, filesScanned: files.length }
}

function main(): void {
  const started = performance.now()
  console.log(`import-boundary — root=${ROOT}`)

  const { violations, exemptionErrors, zonesError, listError, filesScanned } = scanRoot(ROOT)

  if (zonesError) {
    console.error(`CONFIG: ${zonesError}`)
    console.error('\nimport-boundary: R7 cannot name the Kit Apps (exit 2)')
    process.exit(2)
  }

  if (listError) {
    console.error(`CONFIG: ${listError}`)
    console.error('\nimport-boundary: cannot list the checkout files (exit 2)')
    process.exit(2)
  }

  if (exemptionErrors.length > 0) {
    for (const e of exemptionErrors) console.error(`CONFIG: ${e}`)
    console.error(
      '\nimport-boundary: invalid exemptions (exit 2). Each active line needs: path  # reason — #issue',
    )
    console.error(`Fix: edit ${KIT_EXEMPTIONS_REL} or ${PRODUCT_EXEMPTIONS_REL}`)
    process.exit(2)
  }

  if (violations.length > 0) {
    for (const v of violations) {
      console.error(`${v.rule} ${v.file}:${v.line} → ${v.specifier}`)
    }
    console.error(`\nimport-boundary: ${violations.length} violation(s) in ${filesScanned} file(s)`)
    console.error(
      `Fix: remove edge | ${KIT_EXEMPTIONS_REL} or ${PRODUCT_EXEMPTIONS_REL}  # reason — #issue`,
    )
    process.exit(1)
  }

  const ms = Math.round(performance.now() - started)
  console.log(`import-boundary OK — ${filesScanned} files, 0 violations (${ms}ms)`)
  if (ms > 3000) {
    console.warn(`WARN: import-boundary p95 budget 3s exceeded (${ms}ms)`)
  }
  process.exit(0)
}

if (import.meta.main) {
  main()
}
