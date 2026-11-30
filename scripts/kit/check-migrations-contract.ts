#!/usr/bin/env bun
/**
 * CP-MIGRATION-CONTRACT (Roxabi/roxabi-boilerplate-cf#257) — expand → deploy → contract, enforced on D1 migrations.
 *
 * Cloudflare applies `migrations apply --remote` before `wrangler deploy`, so the Worker still
 * serving traffic runs the previous release against the new schema. A migration that removes what
 * that release reads breaks production in the window. Such a migration must be the *contract* step
 * of a later release and say so:
 *
 *   -- kit:contract released=<full sha of the deployed release that stopped using the object>
 *
 * Destructive is measured, not guessed from text: each migration chain is applied in order to an
 * in-memory SQLite database, each file in one transaction as D1 applies it (node:sqlite, which
 * stops at the first failing statement). A file is destructive when a table, view, column, column
 * definition (type, NOT NULL, default, primary key), UNIQUE / PRIMARY KEY index or table storage
 * (rootpage — a rebuild) that existed before it is gone or different after it. Objects a file
 * creates and drops itself never count. A file that SQLite cannot apply fails closed.
 *
 * `released=` must be a full commit sha that does not contain the migration file and is an ancestor
 * of **every** Deploy gate branch (`origin/deploy/*`, Roxabi/roxabi-boilerplate-cf#256) — before a repository's cutover, of the
 * branches Cloudflare builds (`origin/main`, and `origin/staging` when it exists). A file already on
 * every one of them is applied and not re-judged. With none of those refs, the check still fails
 * closed unless the marked file's raw worktree bytes are the blob at that path in a commit reachable
 * from HEAD whose raw header has no `parent` line (Roxabi/roxabi-boilerplate-cf#591). That is this
 * repository's initial snapshot, not a contract against a prior deploy. A shallow repository does
 * not qualify: its commit objects keep parent headers, and revision walking hides those parents.
 * Graft and replace overrides do not qualify. The exception does not prove a sha this repository
 * does not contain. Applied migrations are pinned with path + sha256
 * in config/kit/migrations-contract-grandfathered.txt (kit) and config/product/migrations-contract-
 * grandfathered.txt (product app paths only). Kit apps are the `apps/<name>/` entries of
 * protected_prefixes in config/kit/zero-edit-zones.json — a product app named example-* is a
 * product app. A product copy of a catalog kit module (kit-schema-sync header, payload = catalog
 * kitSha256) is judged at its kit source; in a product, a kit app's contract keeps its marker
 * check, but its released= was judged in the kit.
 *
 * Kit SQL source (ADR-0027 D9): the catalog's source_root is its own required chain in every
 * tree, never a catalog copy of itself. Each catalogued module must carry its kitSha256 there, and
 * an uncatalogued file is refused. Its pins and released= evidence are read at the Kit journal path
 * that applied the same bytes (KIT_JOURNAL), so the register and the Kit's deploy history keep
 * their verdicts; in a product, released= is not re-judged, as for a kit app. In the kit only, the
 * journal must hold a byte-identical copy of every catalogued module.
 *
 * Scope: the Kit SQL source, each carried or Product App's migrations/ directory, and the D1
 * migrations_dir of every Wrangler config under apps/ that is not under an omitted Kit App.
 * Env: MIGRATIONS_CONTRACT_ROOT — override the repository root (self-test harness).
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { isUnderKitApp, loadKitApps } from './lib/kit-apps.ts'
import { KIT_SCHEMA_SOURCE, readCatalog, type SchemaModule } from './lib/kit-schema-input'
import { kitSchemaPayloadSha256 } from './lib/kit-schema-payload'
import {
  d1MigrationDirs,
  resolveMissing,
  wranglerConfigs,
  wranglerRealpath,
} from './lib/wrangler-d1.ts'

const ROOT = resolve(process.env.MIGRATIONS_CONTRACT_ROOT ?? join(import.meta.dirname, '../..'))
const KIT_REGISTER = 'config/kit/migrations-contract-grandfathered.txt'
const PRODUCT_REGISTER = 'config/product/migrations-contract-grandfathered.txt'
const CATALOG = 'config/kit/kit-schema-modules.json'
/** The Kit journal that applies the source's byte-identical copies (ADR-0027 D9). */
const KIT_JOURNAL = 'apps/example-api/migrations'
/** SQLite's own objects; nothing else exists in the measuring database but what the chain creates. */
const INTERNAL = /^sqlite_/

/** columns: name → "type|notnull|default|pk", for tables and views. */
type TableShape = {
  type: string
  rootpage: number
  columns: Map<string, string>
  uniques: Set<string>
}
/** source: the Kit SQL source, judged at the journal path for pins and released= evidence. */
type Chain = { dir: string; files: string[]; source: boolean }
type Catalog = { sourceRoot: string; modules: SchemaModule[] }
type Note = (file: string, problem: string) => void
type Row = Record<string, unknown>
type RegisterOwner = 'kit' | 'product'
type IsKitApp = (path: string) => boolean

/** A register holds its owner's app paths only: a pin in the other one escapes that owner's check (Roxabi/roxabi-boilerplate-cf#318). */
function ownerProblem(path: string, owner: RegisterOwner, isKitApp: IsKitApp): string | null {
  const kitApp = isKitApp(path)
  if (owner === 'kit' && !kitApp)
    return `${path} is not a kit app path — product migrations are grandfathered in ${PRODUCT_REGISTER}`
  if (owner === 'product' && kitApp)
    return `${path} is a kit app path — kit migrations are grandfathered in ${KIT_REGISTER}`
  return null
}

function readRegister(
  rel: string,
  owner: RegisterOwner,
  isKitApp: IsKitApp,
  errors: string[],
): Map<string, string> {
  const pins = new Map<string, string>()
  const path = join(ROOT, rel)
  if (!existsSync(path)) return pins
  readFileSync(path, 'utf8')
    .split('\n')
    .forEach((line, i) => {
      const text = line.replace(/#.*$/, '').trim()
      if (!text) return
      const m = /^(apps\/\S+\.sql)\s+([0-9a-f]{64})$/.exec(text)
      if (!(m?.[1] && m[2])) {
        errors.push(`${rel}:${i + 1}: expected '<apps/…/*.sql> <sha256>', got '${text}'`)
        return
      }
      const problem = ownerProblem(m[1], owner, isKitApp)
      if (problem) {
        errors.push(`${rel}:${i + 1}: ${problem}`)
        return
      }
      pins.set(m[1], m[2])
    })
  return pins
}

/** The schema catalog is required in every tree: it names the Kit SQL source and each kitSha256. */
function readKitCatalog(errors: string[]): Catalog | null {
  const path = join(ROOT, CATALOG)
  if (!existsSync(path)) {
    errors.push(`${CATALOG}: missing — the Kit SQL source cannot be judged`)
    return null
  }
  try {
    const catalog = readCatalog(path)
    const sourceRoot = relative(ROOT, join(ROOT, catalog.sourceRoot))
    if (sourceRoot === KIT_SCHEMA_SOURCE) return { ...catalog, sourceRoot }
    errors.push(
      `${CATALOG}: source_root ${sourceRoot} is not ${KIT_SCHEMA_SOURCE}, the directory @kit/db/kit-schema reads (ADR-0027 D9)`,
    )
  } catch (e) {
    errors.push(`${CATALOG}: ${(e instanceof Error ? e.message : String(e)).split('\n')[0]}`)
  }
  return null
}

/** Each catalogued module is a regular source file with its kitSha256; nothing else is there. */
function sourceModuleProblems(catalog: Catalog, names: string[], note: Note): void {
  const dir = catalog.sourceRoot
  const catalogued = new Set(catalog.modules.map((m) => m.file))
  for (const name of names) {
    if (!catalogued.has(name))
      note(`${dir}/${name}`, 'uncatalogued file in the Kit SQL source — catalog it or remove it')
  }
  for (const m of catalog.modules) {
    const file = `${dir}/${m.file}`
    if (!names.includes(m.file)) {
      if (!lstatSync(join(ROOT, file), { throwIfNoEntry: false }))
        note(file, `catalogued module ${m.id} is missing from the source`)
    } else if (
      createHash('sha256')
        .update(readFileSync(join(ROOT, file)))
        .digest('hex') !== m.kitSha256
    )
      note(
        file,
        `differs from the kitSha256 of module ${m.id} — a Kit change ships as a new module`,
      )
  }
}

/** The Kit SQL source chain: exactly the catalogued modules, each with its kitSha256. */
function sourceChain(catalog: Catalog, errors: string[], note: Note): Chain | null {
  const dir = catalog.sourceRoot
  const abs = join(ROOT, dir)
  if (!statSync(abs, { throwIfNoEntry: false })?.isDirectory()) {
    errors.push(`${dir}: the Kit SQL source named by the ${CATALOG} source_root is missing`)
    return null
  }
  if (realpathSync(abs) !== join(realpathSync(ROOT), dir)) {
    errors.push(`${dir}: the Kit SQL source is reached through a symlink — it holds its own bytes`)
    return null
  }
  const names: string[] = []
  for (const name of readdirSync(abs)
    .filter((f) => f.endsWith('.sql'))
    .sort()) {
    if (lstatSync(join(abs, name)).isFile()) names.push(name)
    else note(`${dir}/${name}`, 'is not a regular file — the Kit SQL source holds its own bytes')
  }
  sourceModuleProblems(catalog, names, note)
  return { dir, files: names.map((name) => `${dir}/${name}`), source: true }
}

/** Kit only: the journal that applies the source holds its own byte-identical copy of each module. */
function journalProblems(catalog: Catalog, errors: string[], note: Note): void {
  const dir = join(ROOT, KIT_JOURNAL)
  if (existsSync(dir) && realpathSync(dir) !== join(realpathSync(ROOT), KIT_JOURNAL)) {
    errors.push(
      `${KIT_JOURNAL}: the Kit journal is reached through a symlink — it holds its own copies`,
    )
    return
  }
  for (const m of catalog.modules) {
    const source = join(ROOT, catalog.sourceRoot, m.file)
    const sourceFile = statSync(source, { throwIfNoEntry: false })
    if (!sourceFile?.isFile()) continue
    const journal = `${KIT_JOURNAL}/${m.file}`
    const copy = lstatSync(join(ROOT, journal), { throwIfNoEntry: false })
    if (!copy)
      note(journal, `catalogued module ${m.id} is missing — copy ${catalog.sourceRoot}/${m.file}`)
    else if (!copy.isFile() || (copy.ino === sourceFile.ino && copy.dev === sourceFile.dev))
      note(journal, 'is not its own regular file — the journal holds its own copy of the source')
    else if (!readFileSync(join(ROOT, journal)).equals(readFileSync(source)))
      note(journal, `differs from the Kit SQL source ${catalog.sourceRoot}/${m.file} byte for byte`)
  }
}

type JournalPathGuard = (path: string) => void

function migrationDir(
  base: string,
  path: string,
  checkComponent: JournalPathGuard | undefined,
): string {
  const abs = resolve(base, path)
  if (!checkComponent) return abs
  const physical = resolveMissing(base, path, checkComponent)
  // Keep the gate's journal paths (used for ownership and pins), but check both
  // paths if following a symlink can change where `..` points.
  if (physical !== abs && path.split('/').includes('..')) resolveMissing(ROOT, abs, checkComponent)
  return abs
}

function migrationDiscoveryPolicy(appsDir: string, omitted: string[]) {
  const excluded = new Set(omitted.map((app) => join(appsDir, app)))
  if (!omitted.length) return { excluded, guard: undefined }
  const physicalApps = wranglerRealpath(appsDir)
  if (physicalApps !== appsDir) for (const app of omitted) excluded.add(join(physicalApps, app))

  const guard = (path: string) => {
    // A retained App's own journal is still required; skipping its bad pointer would hide it.
    if (excluded.has(path))
      throw new Error(`refuses a migration journal under omitted Kit App ${basename(path)}`)
  }
  return { excluded, guard }
}

function addWranglerJournals(
  config: string,
  guard: JournalPathGuard | undefined,
  dirs: Set<string>,
  errors: string[],
): void {
  try {
    const base = dirname(config)
    for (const dir of d1MigrationDirs(config)) dirs.add(migrationDir(base, dir, guard))
  } catch (e) {
    errors.push(`${relative(ROOT, config)}: ${e instanceof Error ? e.message : String(e)}`)
  }
}

/** Absolute migration dirs discovered under apps/ (Wrangler + legacy migrations/). */
function collectMigrationDirs(omitted: string[], errors: string[]): string[] {
  const appsDir = join(ROOT, 'apps')
  if (!existsSync(appsDir)) return []
  const dirs = new Set<string>()
  const { excluded, guard } = migrationDiscoveryPolicy(appsDir, omitted)
  for (const config of wranglerConfigs(appsDir, excluded))
    addWranglerJournals(config, guard, dirs, errors)
  for (const app of readdirSync(appsDir)) {
    const dir = join(appsDir, app)
    if (excluded.has(dir)) continue
    try {
      dirs.add(migrationDir(dir, 'migrations', guard))
    } catch (e) {
      errors.push(`apps/${app}/migrations: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  return [...dirs].sort()
}

/** One chain per migrations_dir, the Kit SQL source first: each is its own database. */
function chains(catalog: Catalog | null, omitted: string[], errors: string[], note: Note): Chain[] {
  const out: Chain[] = []
  const source = catalog && sourceChain(catalog, errors, note)
  if (source) out.push(source)
  for (const abs of collectMigrationDirs(omitted, errors)) {
    if (!(existsSync(abs) && statSync(abs).isDirectory())) continue
    const dir = relative(ROOT, abs)
    if (dir === source?.dir) continue
    const files = readdirSync(abs)
      .filter((f) => f.endsWith('.sql'))
      .sort()
      .map((f) => `${dir}/${f}`)
    if (files.length) out.push({ dir, files, source: false })
  }
  return out
}

function tableColumns(
  all: (sql: string, ...args: string[]) => Row[],
  name: string,
): Map<string, string> {
  const columns = new Map<string, string>()
  let info: Row[] = []
  try {
    info = all('SELECT name, type, "notnull" AS nn, dflt_value, pk FROM pragma_table_info(?)', name)
  } catch {
    // A view over a dropped table or column yields nothing any more: every column is gone.
  }
  for (const c of info) {
    columns.set(String(c.name), `${c.type}|${c.nn}|${c.dflt_value ?? ''}|${c.pk}`)
  }
  return columns
}

function tableUniques(all: (sql: string, ...args: string[]) => Row[], name: string): Set<string> {
  const uniques = new Set<string>()
  for (const idx of all('SELECT name, origin FROM pragma_index_list(?) WHERE "unique" = 1', name)) {
    const cols = all('SELECT name FROM pragma_index_info(?) ORDER BY seqno', String(idx.name))
      .map((c) => String(c.name))
      .join(',')
    uniques.add(`${idx.origin === 'pk' ? 'PRIMARY KEY' : 'UNIQUE'}(${cols})`)
  }
  return uniques
}

function shape(db: DatabaseSync): Map<string, TableShape> {
  const objects = new Map<string, TableShape>()
  const all = (sql: string, ...args: string[]) => db.prepare(sql).all(...args) as Row[]
  for (const row of all(
    "SELECT type, name, rootpage FROM sqlite_master WHERE type IN ('table', 'view')",
  )) {
    const name = String(row.name)
    if (INTERNAL.test(name)) continue
    objects.set(name, {
      type: String(row.type),
      rootpage: Number(row.rootpage ?? 0),
      columns: tableColumns(all, name),
      uniques: row.type === 'table' ? tableUniques(all, name) : new Set(),
    })
  }
  return objects
}

/** What a still-deployed release could be reading that the file took away. */
function removedObjectProblems(
  name: string,
  was: TableShape,
  now: TableShape | undefined,
): string[] {
  if (!now || now.type !== was.type) return [`${was.type} ${name} is gone`]
  const out: string[] = []
  if (was.type === 'table' && now.rootpage !== was.rootpage) out.push(`table ${name} was rebuilt`)
  for (const [c, def] of was.columns) {
    const cur = now.columns.get(c)
    if (cur === undefined) out.push(`column ${name}.${c} is gone`)
    else if (cur !== def) out.push(`column ${name}.${c} changed (${def} → ${cur})`)
  }
  for (const u of was.uniques) if (!now.uniques.has(u)) out.push(`${u} on ${name} is gone`)
  return out
}

function removed(before: Map<string, TableShape>, after: Map<string, TableShape>): string[] {
  const out: string[] = []
  for (const [name, was] of before) out.push(...removedObjectProblems(name, was, after.get(name)))
  return out
}

type GitRun = { status: number | null; stdout: string }

function gitRun(args: string[], noReplace = false): GitRun {
  const result = spawnSync(
    'git',
    [...(noReplace ? ['--no-replace-objects'] : []), '-C', ROOT, ...args],
    { encoding: 'utf8' },
  )
  return { status: result.status, stdout: result.stdout ?? '' }
}

/** Active graft override. Unreadable common dir fails closed: the waiver must not guess. */
function graftOverrideActive(): boolean {
  if (process.env.GIT_GRAFT_FILE) return true
  const common = gitRun(['rev-parse', '--git-common-dir'])
  if (common.status !== 0 || !common.stdout.trim()) return true
  const dir = common.stdout.trim()
  const grafts = join(dir.startsWith('/') ? dir : resolve(ROOT, dir), 'info', 'grafts')
  if (!existsSync(grafts)) return false
  try {
    return readFileSync(grafts, 'utf8')
      .split('\n')
      .some((line) => {
        const trimmed = line.trim()
        return trimmed.length > 0 && !trimmed.startsWith('#')
      })
  } catch {
    return true
  }
}

/** Raw commit header, not a walk. Shallow objects keep `parent` lines; walking hides them. */
function rawParentless(sha: string): boolean {
  const commit = gitRun(['cat-file', 'commit', sha], true)
  if (commit.status !== 0) return false
  const header = commit.stdout.split('\n\n', 1)[0] ?? ''
  return !/^parent /m.test(header)
}

/**
 * Initial snapshot of this repository: raw worktree bytes match the blob at `file` in a
 * parentless commit reachable from HEAD. Not a proof of commits this repository does not contain.
 * `rev-list --max-parents=0` only enumerates candidates; the raw header decides.
 */
function snapshotBootstrap(file: string): boolean {
  const shallow = gitRun(['rev-parse', '--is-shallow-repository'])
  if (shallow.status !== 0 || shallow.stdout.trim() !== 'false') return false
  if (graftOverrideActive()) return false
  const replacements = gitRun(['for-each-ref', '--format=%(refname)', 'refs/replace'])
  if (replacements.status !== 0 || replacements.stdout.trim()) return false
  const listed = gitRun(['rev-list', '--max-parents=0', 'HEAD'])
  if (listed.status !== 0) return false
  const raw = gitRun(['hash-object', '--no-filters', '--', file])
  if (raw.status !== 0) return false
  const blob = raw.stdout.trim()
  for (const sha of listed.stdout.split('\n').filter(Boolean)) {
    if (!rawParentless(sha)) continue
    const at = gitRun(['rev-parse', `${sha}:${file}`], true)
    if (at.status === 0 && at.stdout.trim() === blob) return true
  }
  return false
}

function releasedWithoutBaseline(
  git: (args: string[]) => { status: number | null },
  ref: string,
  file: string,
): string | null {
  if (!/^[0-9a-f]{40}$/.test(ref)) {
    return `released=${ref} is not a full 40-hex commit sha (a ref or short sha moves)`
  }
  if (
    git(['cat-file', '-e', `${ref}^{commit}`]).status === 0 &&
    git(['cat-file', '-e', `${ref}:${file}`]).status === 0
  ) {
    return `released=${ref} already contains ${file} — the contract must ship in a later release`
  }
  if (snapshotBootstrap(file)) return null
  return `released=${ref} cannot be checked: no origin/deploy/* nor origin/main`
}

/**
 * `released=<sha>`: a full commit sha (a moving ref would re-judge the file on every later commit)
 * that does not contain this migration yet and was deployed everywhere the file will be applied.
 * No baseline ref: `releasedWithoutBaseline` (Roxabi/roxabi-boilerplate-cf#591).
 */
function releasedProblem(ref: string, file: string): string | null {
  const git = (args: string[]) => spawnSync('git', ['-C', ROOT, ...args], { encoding: 'utf8' })
  const refs = (prefix: string) =>
    git(['for-each-ref', '--format=%(refname)', prefix]).stdout.split('\n').filter(Boolean)
  const deploy = refs('refs/remotes/origin/deploy/')
  const bases = deploy.length
    ? deploy
    : [...refs('refs/remotes/origin/main'), ...refs('refs/remotes/origin/staging')]
  const shown = bases.map((b) => b.replace('refs/remotes/', '')).join(', ')
  if (!bases.length) return releasedWithoutBaseline(git, ref, file)
  if (bases.every((b) => git(['cat-file', '-e', `${b}:${file}`]).status === 0)) return null
  if (!/^[0-9a-f]{40}$/.test(ref)) {
    return `released=${ref} is not a full 40-hex commit sha (a ref or short sha moves)`
  }
  if (git(['cat-file', '-e', `${ref}^{commit}`]).status !== 0) {
    return `released=${ref} does not resolve to a commit in this repository`
  }
  if (git(['cat-file', '-e', `${ref}:${file}`]).status === 0) {
    return `released=${ref} already contains ${file} — the contract must ship in a later release`
  }
  const missing = bases.filter((b) => git(['merge-base', '--is-ancestor', ref, b]).status !== 0)
  if (missing.length) {
    return `released=${ref} is not deployed on ${missing.map((b) => b.replace('refs/remotes/', '')).join(', ')} (checked: ${shown})`
  }
  return null
}

function apply(db: DatabaseSync, sql: string): string | null {
  try {
    db.exec('BEGIN')
    db.exec(sql)
    db.exec('COMMIT')
    return null
  } catch (e) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // no transaction left to roll back
    }
    return e instanceof Error ? e.message : String(e)
  }
}
type JudgeCtx = {
  pins: Map<string, string>
  kitModules: Set<string>
  productMode: boolean
  isKitApp: IsKitApp
  note: Note
}

type JudgeResult =
  | { kind: 'break' }
  | { kind: 'grandfathered' }
  | { kind: 'kit-copy' }
  | { kind: 'judged' }

/** `evidence` is the register path: the file itself, or for the Kit SQL source the journal copy. */
function pinVerdict(
  file: string,
  evidence: string,
  abs: string,
  ctx: JudgeCtx,
): JudgeResult | null {
  const pin = ctx.pins.get(evidence)
  if (pin === undefined) return null
  if (pin === createHash('sha256').update(readFileSync(abs)).digest('hex')) {
    return { kind: 'grandfathered' }
  }
  ctx.note(file, 'grandfathered with another sha256 — an applied migration was edited')
  return { kind: 'judged' }
}

function kitCopyVerdict(file: string, abs: string, sql: string, ctx: JudgeCtx): JudgeResult | null {
  // Only the starter's headed copies may reuse the catalog verdict inside a kit app.
  // The Kit SQL source never reaches this verdict; journals and every other kit app remain judged.
  if (ctx.isKitApp(file)) {
    if (!/^apps\/starter-api\/migrations\/[^/]+\.sql$/.test(file)) return null
    if (!sql.startsWith('-- kit-schema: ')) return null
  }
  const payload = kitSchemaPayloadSha256(abs)
  if (payload !== null && ctx.kitModules.has(payload)) return { kind: 'kit-copy' }
  return null
}

/** `releasedAt`: the path whose deploy history judges released=, or null when the kit judged it. */
function noteContractProblems(
  file: string,
  releasedAt: string | null,
  sql: string,
  before: Map<string, TableShape>,
  db: DatabaseSync,
  ctx: JudgeCtx,
): void {
  const marker = /^\s*--\s*kit:contract\b(.*)$/m.exec(sql)
  const ref = marker?.[1] ? /\breleased=(\S+)/.exec(marker[1])?.[1] : undefined
  if (marker && !ref) {
    ctx.note(
      file,
      '`-- kit:contract` needs released=<full sha of the release that stopped using the object>',
    )
  }
  const problem = ref && releasedAt ? releasedProblem(ref, releasedAt) : null
  if (problem) ctx.note(file, problem)
  const destroyed = removed(before, shape(db))
  if (destroyed.length && !(ref && !problem)) {
    for (const d of destroyed)
      ctx.note(file, `${d} without a valid \`-- kit:contract released=<commit>\``)
  }
}

function judgeOneMigration(
  db: DatabaseSync,
  file: string,
  source: boolean,
  ctx: JudgeCtx,
): JudgeResult {
  const abs = join(ROOT, file)
  const sql = readFileSync(abs, 'utf8')
  const before = shape(db)
  const failure = apply(db, sql)
  if (failure) {
    ctx.note(file, `cannot be applied to SQLite, so it cannot be judged: ${failure}`)
    return { kind: 'break' }
  }
  // The source's applied history is the journal copy of the same bytes (ADR-0027 D9).
  const evidence = source ? `${KIT_JOURNAL}/${basename(file)}` : file
  const pinned = pinVerdict(file, evidence, abs, ctx)
  if (pinned) return pinned
  const kit = source ? null : kitCopyVerdict(file, abs, sql, ctx)
  if (kit) return kit
  // In a product, released= of a kit app or of the Kit SQL source was judged against the kit's deploys.
  const releasedAt = ctx.productMode && (source || ctx.isKitApp(file)) ? null : evidence
  noteContractProblems(file, releasedAt, sql, before, db, ctx)
  return { kind: 'judged' }
}

function tallyResult(
  result: JudgeResult,
  counts: { grandfathered: number; kitCopies: number },
): 'continue' | 'break' {
  if (result.kind === 'break') return 'break'
  if (result.kind === 'grandfathered') counts.grandfathered++
  if (result.kind === 'kit-copy') counts.kitCopies++
  return 'continue'
}

function runChains(
  catalog: Catalog | null,
  omitted: string[],
  errors: string[],
  ctx: JudgeCtx,
): { files: number; grandfathered: number; kitCopies: number } {
  const counts = { grandfathered: 0, kitCopies: 0 }
  let files = 0
  for (const chain of chains(catalog, omitted, errors, ctx.note)) {
    // Double-quoted string literals stay allowed, as in stock SQLite.
    const db = new DatabaseSync(':memory:', { enableDoubleQuotedStringLiterals: true })
    db.exec('PRAGMA foreign_keys = ON')
    for (const file of chain.files) {
      files++
      if (tallyResult(judgeOneMigration(db, file, chain.source, ctx), counts) === 'break') break
    }
    db.close()
  }
  return { files, ...counts }
}

function reportFindings(errors: string[], findings: Map<string, string[]>): boolean {
  for (const e of errors) console.error(`check-migrations-contract: config error: ${e}`)
  for (const [file, problems] of findings) {
    console.error(`check-migrations-contract: ${file}`)
    for (const p of problems) console.error(`  ${p}`)
  }
  return errors.length > 0 || findings.size > 0
}

function main(): void {
  const errors: string[] = []
  const { apps, omitted } = loadKitApps(ROOT)
  for (const app of omitted)
    console.log(`migrations-contract:check: skipped journal discovery for omitted Kit App ${app}`)
  const isKitApp: IsKitApp = (path) => apps.some((app) => isUnderKitApp(path, app))
  const pins = new Map([
    ...readRegister(KIT_REGISTER, 'kit', isKitApp, errors),
    ...readRegister(PRODUCT_REGISTER, 'product', isKitApp, errors),
  ])
  const findings = new Map<string, string[]>()
  const note: Note = (file, problem) => findings.set(file, [...(findings.get(file) ?? []), problem])
  const catalog = readKitCatalog(errors)
  const ctx: JudgeCtx = {
    pins,
    kitModules: new Set(catalog?.modules.map((m) => m.kitSha256)),
    productMode: existsSync(join(ROOT, 'config/product/inheritance.json')),
    isKitApp,
    note,
  }
  if (catalog && !ctx.productMode) journalProblems(catalog, errors, note)
  const { files, grandfathered, kitCopies } = runChains(catalog, omitted, errors, ctx)
  if (reportFindings(errors, findings)) {
    console.error(
      'check-migrations-contract: FAIL — expand (additive migration + code tolerant of both schemas) → deploy → contract (destructive migration in a later release, marked). docs/kit/deploy-cloudflare.md §5b',
    )
    process.exit(1)
  }
  console.log(
    `check-migrations-contract: OK (${files} migration(s), ${grandfathered} grandfathered, ${kitCopies} kit-module copies)`,
  )
}

try {
  main()
} catch (error) {
  console.error(
    `check-migrations-contract: config error: ${error instanceof Error ? error.message : String(error)}`,
  )
  process.exitCode = 1
}
