#!/usr/bin/env bun
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { constants } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { kitAppNames } from './lib/kit-apps'
import { idPattern, readCatalog, readManifest, type SchemaRecord } from './lib/kit-schema-input'
import { kitSchemaPayloadSha256 } from './lib/kit-schema-payload'

const label = 'kit-schema-sync:'
const header = '-- kit-schema: '
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const sqlSuffix = Buffer.from('.sql')

interface SyncArgs {
  app: string
  modules: string | undefined
  adopt: boolean
  dryRun: boolean
  check: boolean
}

function die(message: string): never {
  throw new Error(message)
}

function usage() {
  console.error(
    'usage: kit-schema-sync.sh --app <apps/foo-api> [--modules core|all|<comma-sets>] [--adopt] [--dry-run | --check]',
  )
}

function parseArgs(args: string[]): SyncArgs | undefined {
  let app = ''
  let modules: string | undefined
  let adopt = false
  let dryRun = false
  let check = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    switch (arg) {
      case '--app':
      case '--modules': {
        const value = args[++i]
        if (value === undefined) die(`missing value for ${arg}`)
        if (arg === '--app') app = value
        else modules = value
        break
      }
      case '--adopt':
        adopt = true
        break
      case '--dry-run':
        dryRun = true
        break
      case '--check':
        check = true
        break
      case '--help':
      case '-h':
        usage()
        return undefined
      default:
        usage()
        die(`unknown argument: ${arg}`)
    }
  }
  if (check && dryRun) {
    usage()
    die('--check and --dry-run are exclusive')
  }
  if (!app) {
    usage()
    die('--app is required')
  }
  return { app, modules, adopt, dryRun, check }
}

function decodePath(bytes: Buffer, context: string): string {
  try {
    return decoder.decode(bytes)
  } catch {
    return die(`non-UTF-8 path in ${context}`)
  }
}

function physicalPath(file: string): string {
  // realpath's byte result distinguishes a literal U+FFFD name from malformed UTF-8.
  return decodePath(realpathSync(file, { encoding: 'buffer' }), file)
}

function sqlNames(dir: string): string[] {
  if (!isDirectory(dir)) return []
  const names: string[] = []
  for (const bytes of readdirSync(dir, { encoding: 'buffer' }).sort(Buffer.compare)) {
    if (bytes[0] === 46 || !bytes.subarray(-sqlSuffix.length).equals(sqlSuffix)) continue
    const name = decodePath(bytes, dir)
    if (name.includes('\n')) die(`SQL filename contains a newline in ${dir}`)
    names.push(name)
  }
  return names
}

function isFile(file: string): boolean {
  return statSync(file, { throwIfNoEntry: false })?.isFile() ?? false
}

function isDirectory(file: string): boolean {
  return statSync(file, { throwIfNoEntry: false })?.isDirectory() ?? false
}

function fileSha256(file: string): string {
  if (!isFile(file)) die(`sha256 failed for ${file}`)
  // GNU sha256sum escapes backslashes in its filename column and prefixes the output with '\\'.
  return `${file.includes('\\') ? '\\' : ''}${createHash('sha256').update(readFileSync(file)).digest('hex')}`
}

function payload(file: string, refusal: string): string {
  try {
    const sha = kitSchemaPayloadSha256(file)
    if (sha !== null) return sha
  } catch (error) {
    console.error(error)
  }
  return die(refusal)
}

// Bash's associative arrays expose bucket order, not insertion order. It determines the first
// unknown CLI set reported and the order of retired rows appended after current catalog entries.
function bashKeys(keys: Iterable<string>): string[] {
  let buckets = new Map<number, string[]>()
  let mask = 1023
  let count = 0
  function insert(key: string) {
    let hash = 2166136261
    for (const byte of Buffer.from(key)) hash = Math.imul(hash, 16777619) ^ byte
    const index = hash & mask
    const bucket = buckets.get(index)
    if (bucket) bucket.unshift(key)
    else buckets.set(index, [key])
  }
  const ordered = () =>
    [...buckets.keys()].sort((a, b) => a - b).flatMap((key) => buckets.get(key) ?? [])
  for (const key of keys) {
    if (count >= (mask + 1) * 2) {
      const before = ordered()
      mask = (mask + 1) * 4 - 1
      buckets = new Map()
      for (const old of before) insert(old)
    }
    insert(key)
    count++
  }
  return ordered()
}

function manifestSets(sets: Set<string>): string[] {
  if (!sets.size) return []
  const locale = process.env.LC_ALL || process.env.LC_COLLATE || process.env.LANG || 'C'
  if (['C', 'POSIX', 'C.UTF-8', 'C.utf8'].includes(locale)) return [...sets].sort()
  const sorted = spawnSync('sort', { input: `${[...sets].join('\n')}\n`, encoding: 'utf8' })
  if (sorted.signal) process.exit(128 + constants.signals[sorted.signal])
  if (sorted.stderr) process.stderr.write(sorted.stderr)
  if (sorted.error) throw sorted.error
  if (sorted.status !== 0) die('failed to list sets')
  return sorted.stdout.trimEnd().split('\n')
}

function publish(file: string, mode: number, contents: (fd: number) => void, append: boolean) {
  const temp = `${file}.${randomUUID()}`
  const fd = openSync(temp, 'wx', mode)
  try {
    try {
      contents(fd)
    } finally {
      closeSync(fd)
    }
    if (append) {
      try {
        linkSync(temp, file)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          die(`refusing to overwrite existing migrations/${basename(file)}`)
        }
        throw error
      }
    } else {
      renameSync(temp, file)
    }
  } finally {
    rmSync(temp, { force: true })
  }
}

function resolveApp(root: string, app: string) {
  const requestedPath = app.startsWith('/') || isDirectory(app) ? app : `${root}/${app}`
  if (!isDirectory(requestedPath)) die(`app directory not found: ${app}`)
  // Bash tests the supplied spelling first, then uses logical cd followed by physical pwd.
  const pwd = process.env.PWD
  const cwd = process.cwd()
  const logicalCwd = pwd && isDirectory(pwd) && physicalPath(pwd) === cwd ? pwd : cwd
  const appDir = physicalPath(resolve(logicalCwd, requestedPath))
  if (appDir.includes('\n')) die('app path contains a newline')
  let kitApps: string[]
  try {
    kitApps = kitAppNames(`${root}/config/kit/zero-edit-zones.json`)
  } catch (error) {
    console.error(error)
    return die('cannot read the kit apps from config/kit/zero-edit-zones.json')
  }
  for (const name of kitApps) {
    if (`${appDir}/`.startsWith(`${root}/apps/${name}/`))
      die(`refuse kit app apps/${name} (applied SSoT)`)
  }
  const migrations = `${appDir}/migrations`
  const manifestFile = `${appDir}/kit-schema-manifest.json`
  if (!isDirectory(migrations) && lstatSync(migrations, { throwIfNoEntry: false })) {
    die(`migrations is not a directory: ${migrations}`)
  }
  if (isDirectory(manifestFile)) die(`manifest is a directory: ${manifestFile}`)
  return { appDir, migrations, manifestFile }
}

function loadCatalog(root: string, catalogFile: string) {
  const { sourceRoot, modules } = readCatalog(catalogFile)
  if (!modules.length) die('catalog has no modules')
  const source = `${root}/${sourceRoot}`
  if (!isDirectory(source)) die(`missing kit source_root ${sourceRoot}`)
  const catalogNames = new Set(modules.map((m) => m.file))
  const catalogIds = new Map(modules.map((m) => [m.id, m]))
  const validSets = new Set(modules.map((m) => m.set))
  for (const name of sqlNames(source)) {
    if (!catalogNames.has(name)) die(`uncatalogued kit SQL ${sourceRoot}/${name}`)
  }
  return { sourceRoot, source, modules, catalogIds, validSets }
}

function resolveInputs(args: SyncArgs) {
  const root = physicalPath(join(import.meta.dir, '../..'))
  const catalogFile = process.env.KIT_SCHEMA_CATALOG || `${root}/config/kit/kit-schema-modules.json`
  // Bun's argv and env replace undecodable bytes. Do not bind a potentially different path.
  if (args.app.includes('\uFFFD') || catalogFile.includes('\uFFFD'))
    die('non-UTF-8 --app or catalog path')
  if (!isFile(catalogFile)) die(`missing catalog ${catalogFile}`)
  const { appDir, migrations, manifestFile } = resolveApp(root, args.app)
  const { sourceRoot, source, modules, catalogIds, validSets } = loadCatalog(root, catalogFile)
  return { appDir, migrations, manifestFile, sourceRoot, source, modules, catalogIds, validSets }
}

function parseSelection(modules: string | undefined, validSets: Set<string>) {
  const selectedParts = (modules ?? 'core').split('\n', 1)[0]?.split(',') ?? []
  const wanted = new Set(
    selectedParts.map((s) => s.replace(/^[ \t\r\v\f]+|[ \t\r\v\f]+$/g, '')).filter(Boolean),
  )
  const all = wanted.delete('all')
  if (!(all || wanted.size)) die('--modules is empty')
  for (const set of bashKeys(wanted)) if (!validSets.has(set)) die(`unknown module set: ${set}`)
  return { all, wanted }
}

function loadManifest(manifestFile: string, validSets: Set<string>) {
  const exists = isFile(manifestFile)
  const manifest = exists ? readManifest(manifestFile) : { version: 1, modules: {} }
  const setsPresent = manifest.sets !== undefined
  const persisted = new Set(manifest.sets)
  for (const set of [...persisted].sort()) {
    if (!validSets.has(set)) die(`manifest sets names unknown set: ${set}`)
  }
  const records = new Map(Object.entries(manifest.modules))
  return { exists, manifest, setsPresent, persisted, records }
}

function maxKitPrefix(sql: { name: string }[]) {
  let prefix = 0
  for (const { name } of sql) {
    const n = Number(/^([0-9]{4})_/.exec(name)?.[1])
    if (n <= 999 && n > prefix) prefix = n
  }
  return prefix
}

async function syncSchema(args: SyncArgs): Promise<number> {
  const { appDir, migrations, manifestFile, sourceRoot, source, modules, catalogIds, validSets } =
    resolveInputs(args)
  const { all, wanted } = parseSelection(args.modules, validSets)
  const selected = (set: string) => all || wanted.has(set)
  const { exists, manifest, setsPresent, persisted, records } = loadManifest(
    manifestFile,
    validSets,
  )
  const claimed = new Set([...records.values()].map((record) => record.productFile))
  const sql = sqlNames(migrations).map((name) => ({
    name,
    path: `${migrations}/${name}`,
    rel: `migrations/${name}`,
  }))
  const lines = new Map<string, [string, string]>()
  const hashes = new Map<string, string>()
  function firstLines(path: string): [string, string] {
    const cached = lines.get(path)
    if (cached) return cached
    // Bash read preserves a final unterminated line, drops NULs, and removes one trailing CR.
    const [one = '', two = ''] = readFileSync(path, 'utf8').split('\n', 2)
    const normalize = (line: string) => line.replaceAll('\0', '').replace(/\r$/, '')
    const entry: [string, string] = [normalize(one), normalize(two)]
    lines.set(path, entry)
    return entry
  }
  function sha(path: string): string {
    const old = hashes.get(path)
    if (old !== undefined) return old
    const value = fileSha256(path)
    hashes.set(path, value)
    return value
  }
  let setsDirty = false
  const remember = (set: string) => {
    if (!persisted.has(set)) setsDirty = true
    persisted.add(set)
  }
  if (!exists && sql.some(({ path }) => isFile(path) && firstLines(path)[0].startsWith(header))) {
    die('manifest missing while kit-schema headed files exist; not rebuilding to core')
  }
  function deriveLegacySets() {
    setsDirty = true
    remember('core')
    for (const id of records.keys()) {
      const module = catalogIds.get(id)
      if (module) remember(module.set)
    }
    for (const { name, path } of sql) {
      const set = setFromLegacyHeader(name, path)
      if (set) remember(set)
    }
  }
  function setFromLegacyHeader(name: string, path: string) {
    if (!isFile(path)) return
    const line = firstLines(path)[0]
    if (!line.startsWith(header)) return
    const id = line.slice(header.length)
    if (!idPattern.test(id)) die(`invalid kit-schema header in ${name}`)
    const module = catalogIds.get(id)
    if (!module) return
    if (
      payload(path, `headed ${id} is not a canonical kit header (${name})`) !== module.kitSha256
    ) {
      die(`headed ${id} drifted; not rewriting ${name}`)
    }
    return module.set
  }
  if (exists && !setsPresent) deriveLegacySets()

  function configureSelection() {
    if (args.modules !== undefined || args.adopt) {
      for (const set of all ? validSets : wanted) remember(set)
    }
    if (args.modules === undefined) {
      selectDefaultSets()
    } else if (!all) {
      refuseOmittedSets()
    }
  }
  function selectDefaultSets() {
    if (!exists) {
      if (!validSets.has('audit')) die('catalog has no audit set')
      wanted.add('audit')
      remember('core')
      remember('audit')
    }
    wanted.add('core')
    for (const set of persisted) wanted.add(set)
  }
  function refuseOmittedSets() {
    const omitted = modules.filter(
      (m) => (m.set === 'core' || persisted.has(m.set)) && !wanted.has(m.set) && !records.has(m.id),
    )
    if (omitted.length)
      die(
        `opted-in set omitted from --modules; catalog ids not in manifest: ${omitted.map((m) => m.id).join(' ')}`,
      )
  }
  configureSelection()

  type Op = { id: string; record: SchemaRecord; src?: { path: string; relative: string } }
  const plan: Op[] = []
  const unmatched: string[] = []
  let prefix = maxKitPrefix(sql)
  function verifyRecorded(id: string, kitSha256: string, recorded: SchemaRecord) {
    if (recorded.kitSha256 !== kitSha256)
      die(`module ${id} mutated; add a new module id, never edit applied SQL`)
    const rel = recorded.productFile
    const local = `${appDir}/${rel}`
    if (!isFile(local)) die(`recorded ${id} missing ${rel}`)
    if (payload(local, `recorded ${id} is not a readable payload ${rel}`) !== kitSha256) {
      die(`recorded ${id} body drifted; not rewriting ${rel}`)
    }
  }

  function findExisting(id: string, kitSha256: string) {
    return (
      sql.find((item) => !claimed.has(item.rel) && sha(item.path) === kitSha256) ??
      sql.find((item) => {
        if (claimed.has(item.rel)) return false
        const [first, second] = firstLines(item.path)
        if (first !== `${header}${id}`) return false
        const body = payload(item.path, `headed ${id} is not a canonical kit header (${item.rel})`)
        if (second !== `-- kit-sha256: ${kitSha256}` || body !== kitSha256)
          die(`headed ${id} drifted; not rewriting ${item.rel}`)
        return true
      })
    )
  }

  function planModule(id: string, file: string, kitSha256: string) {
    const path = `${source}/${file}`
    const relative = `${sourceRoot}/${file}`
    if (!isFile(path)) die(`missing kit source ${relative}`)
    const live = fileSha256(path)
    if (live !== kitSha256) die(`catalog pin mismatch ${id}: live ${live} != ${kitSha256}`)
    const recorded = records.get(id)
    if (recorded) return verifyRecorded(id, kitSha256, recorded)
    const found = findExisting(id, kitSha256)
    if (found) {
      claimed.add(found.rel)
      plan.push({ id, record: { kitSha256, productFile: found.rel } })
      return
    }
    if (args.adopt) {
      console.error(`${label} skip ${id} (not present)`)
      unmatched.push(id)
      return
    }
    if (++prefix > 999) die('kit migration band overflow (0001-0999)')
    const productFile = `migrations/${String(prefix).padStart(4, '0')}_kit_${id}.sql`
    if (lstatSync(`${appDir}/${productFile}`, { throwIfNoEntry: false }))
      die(`refusing to overwrite existing ${productFile}`)
    claimed.add(productFile)
    plan.push({ id, record: { kitSha256, productFile }, src: { path, relative } })
  }
  for (const { id, file, set, kitSha256 } of modules) {
    if (selected(set)) planModule(id, file, kitSha256)
  }

  function refuseUnselectedFiles() {
    const unselectedSets = new Set<string>()
    const unselectedFiles: string[] = []
    for (const { path, rel } of sql) {
      if (!isFile(path) || claimed.has(rel)) continue
      const match = matchUnclaimed(path, rel)
      if (match && !selected(match.set)) {
        unselectedSets.add(match.set)
        unselectedFiles.push(rel)
      }
    }
    if (unselectedSets.size) {
      const hint = [...new Set(['core', ...wanted, ...unselectedSets])].sort().join(',')
      die(
        `unclaimed catalog files for unselected set ${[...unselectedSets].sort()}: ${unselectedFiles.join(' ')}; --adopt cannot append a missing id of a partial set; run without --adopt: --modules ${hint}`,
      )
    }
  }
  function matchUnclaimed(path: string, rel: string) {
    const digest = sha(path)
    const line = firstLines(path)[0]
    const headed = line.startsWith(header) ? catalogIds.get(line.slice(header.length)) : undefined
    if (!headed) return modules.find((m) => m.kitSha256 === digest)
    if (
      payload(path, `headed ${headed.id} is not a canonical kit header (${rel})`) !==
      headed.kitSha256
    ) {
      die(`headed ${headed.id} drifted; not rewriting ${rel}`)
    }
    return headed
  }
  if (args.adopt || !exists || !setsPresent) refuseUnselectedFiles()
  if (unmatched.length) die(`adopt unmatched: ${unmatched.join(' ')}`)

  const describe = ({ src, record }: Op) =>
    console.log(`${label} ${src ? 'write' : 'record'} ${record.productFile}`)
  function reportPlan() {
    const changes = plan.length > 0 || setsDirty
    for (const op of plan) describe(op)
    if (setsDirty) console.log(`${label} record sets ${[...persisted].sort().join(',')}`)
    if (!args.check) return 0
    if (changes) {
      console.error(`${label} check failed: sync required; run the same command without --check`)
      return 2
    }
    console.log(`${label} check ok`)
    return 0
  }

  async function applyPlan() {
    for (const op of plan) {
      await setImmediate()
      describe(op)
      const { id, record, src } = op
      if (src) {
        mkdirSync(migrations, { recursive: true })
        publish(
          `${appDir}/${record.productFile}`,
          0o666,
          (fd) => {
            writeFileSync(
              fd,
              `${header}${id}\n-- kit-sha256: ${record.kitSha256}\n-- kit-source: ${src.relative}\n-- Do not edit this file. Kit changes ship as a new module id.\n\n`,
            )
            writeFileSync(fd, readFileSync(src.path))
          },
          true,
        )
      }
      records.set(id, record)
    }
    if (plan.length > 0 || setsDirty) {
      await setImmediate()
      writeManifest()
    }
  }
  function writeManifest() {
    if (typeof manifest.app !== 'string' || !manifest.app) manifest.app = args.app
    const sorted = [
      ...modules.map((m) => m.id),
      ...bashKeys(records.keys()).filter((id) => !catalogIds.has(id)),
    ]
    const output: Record<string, SchemaRecord> = {}
    for (const id of sorted) {
      const record = records.get(id)
      if (record) output[id] = Object.assign({}, manifest.modules[id], record)
    }
    manifest.modules = output
    manifest.sets = manifestSets(persisted)
    publish(
      manifestFile,
      0o600,
      (fd) => writeFileSync(fd, `${JSON.stringify(manifest, null, 2)}\n`),
      false,
    )
  }
  await setImmediate()
  if (args.check || args.dryRun) return reportPlan()
  await applyPlan()
  return 0
}

process.once('SIGINT', () => process.exit(130))
process.once('SIGTERM', () => process.exit(143))
try {
  const args = parseArgs(process.argv.slice(2))
  if (args) process.exitCode = await syncSchema(args)
} catch (error) {
  const message = (error as Error).message
  console.error(`${label} ${message}`)
  process.exitCode = 1
}
