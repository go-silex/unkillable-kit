import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  type Stats,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '../..')
const SELF = 'scripts/kit/test-coverage.ts'
const EXT_FILE = 'config/product/coverage-order.txt'
const PARTITIONS_FILE = 'config/product/coverage-partitions.txt'

// Tier declarations only fix run order; manifest discovery fixes membership.
const COVERAGE_HIGH = ['packages/auth', 'packages/core', 'apps/starter-api', 'apps/example-api']
const COVERAGE_MEDIUM = [
  'packages/storage',
  'packages/db',
  'packages/types',
  'packages/api-client',
  'packages/mcp',
  'packages/email',
  'packages/i18n',
  'packages/flows',
  'packages/tasks',
  'packages/comments',
  'packages/notifications',
  'packages/changelog',
]
const COVERAGE_LOWER = ['packages/ui', 'apps/starter-web', 'apps/example-web', 'apps/mcp-example']
const COVERAGE_PARTITIONS = ['apps/example-api 2']
const kitOrder = [...COVERAGE_HIGH, ...COVERAGE_MEDIUM, ...COVERAGE_LOWER]

function refuse(message: string): never {
  console.error(message)
  process.exit(1)
}

function discoverWorkspaces(): string[] {
  const manifest = JSON.parse(readFileSync('package.json', 'utf8')) as { workspaces?: string[] }
  const found: string[] = []
  for (const glob of manifest.workspaces ?? []) {
    const match = /^(.+)\/\*$/.exec(glob)
    if (!match) refuse(`test-coverage: unsupported workspace glob "${glob}"`)
    const base = match[1]
    const baseDir = join(ROOT, base)
    if (!existsSync(baseDir)) continue
    const names = readdirSync(baseDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
    for (const name of names) {
      const path = join(baseDir, name, 'package.json')
      if (!existsSync(path)) continue
      const pkg = JSON.parse(readFileSync(path, 'utf8')) as { scripts?: Record<string, string> }
      if (pkg.scripts?.['test:coverage']) found.push(`${base}/${name}`)
    }
  }
  return found
}

function optionalStat(path: string): Stats | undefined {
  try {
    return statSync(path, { throwIfNoEntry: false })
  } catch (error) {
    // Bash -e/-f treat an unresolvable path (such as a symlink loop) as absent.
    if (error instanceof Error && 'code' in error) return undefined
    throw error
  }
}

function fields(raw: string): string[] {
  // Shell read uses only space and tab here, not CR, for field splitting.
  return raw
    .split('#', 1)[0]
    .split(/[ \t]+/)
    .filter(Boolean)
}

type Ownership = (workspace: string) => boolean

// ADR-0024 D2: Product files declare Product Apps only, so a Product-only change cannot reach a
// Kit workspace's tier or partitions. Ownership is imported on demand, only when a Product file
// exists: a tree without one still lists standalone, without the enrollment module.
async function productOwnership(): Promise<Ownership> {
  if (!(optionalStat(EXT_FILE) || optionalStat(PARTITIONS_FILE)))
    return () => refuse('test-coverage: Product declarations appeared while resolving the bar')
  try {
    const { isProductApp, kitAppPrefixes } = await import('./root-gate-enrollment')
    const kitApps = kitAppPrefixes(ROOT)
    return (workspace) => isProductApp(workspace, kitApps)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return refuse(`test-coverage: cannot read Kit App ownership: ${reason}`)
  }
}

function declaredOrder(isProductApp: Ownership) {
  let failed = false
  const origins = new Map<string, string>()
  const productTiers = { high: [] as string[], medium: [] as string[], lower: [] as string[] }
  function declare(workspace: string, origin: string): boolean {
    if (origins.has(workspace)) {
      console.error(
        `✗ duplicate entry: ${workspace} is declared in ${origins.get(workspace)} and again in ${origin}`,
      )
      console.error('  → keep a single declaration (a workspace has exactly one tier)')
      failed = true
      return false
    }
    origins.set(workspace, origin)
    return true
  }
  for (const workspace of kitOrder) declare(workspace, SELF)
  const productLines = optionalStat(EXT_FILE)?.isFile()
    ? readFileSync(EXT_FILE, 'utf8').replaceAll('\0', '').split('\n')
    : []
  for (const [index, raw] of productLines.entries()) {
    const parts = fields(raw)
    if (!parts.length) continue
    const origin = `${EXT_FILE}:${index + 1}`
    if (parts.length !== 2) {
      console.error(`✗ malformed line ${origin}: expected "<tier> <workspace>", got "${raw}"`)
      failed = true
      continue
    }
    const [tier, workspace] = parts
    if (tier !== 'high' && tier !== 'medium' && tier !== 'lower') {
      console.error(`✗ unknown tier "${tier}" at ${origin} (allowed: high, medium, lower)`)
      failed = true
    } else if (!isProductApp(workspace)) {
      console.error(`✗ ${origin}: ${workspace} is not a Product App`)
      console.error(`  → only Product Apps take a tier here; Kit tiers live in ${SELF}`)
      failed = true
    } else if (declare(workspace, origin)) productTiers[tier].push(workspace)
  }
  const order = [
    ...COVERAGE_HIGH,
    ...productTiers.high,
    ...COVERAGE_MEDIUM,
    ...productTiers.medium,
    ...COVERAGE_LOWER,
    ...productTiers.lower,
  ]
  return { order, origins, failed }
}

function resolveOrder(isProductApp: Ownership): { order: string[]; origins: Map<string, string> } {
  const { order, origins, failed: declarationFailed } = declaredOrder(isProductApp)
  let failed = declarationFailed
  const discovered = discoverWorkspaces()
  if (!discovered.length)
    refuse('test-coverage: no workspace declares a "test:coverage" script — discovery is broken')
  for (const workspace of discovered) {
    if (origins.has(workspace)) continue
    console.error(`✗ unknown workspace: ${workspace} declares test:coverage but has no risk tier`)
    console.error(
      `  → a Product App: add "<high|medium|lower> ${workspace}" to ${EXT_FILE}; a Kit workspace: a COVERAGE_* tier in ${SELF}`,
    )
    failed = true
  }
  const membership = new Set(discovered)
  for (const workspace of order) {
    if (membership.has(workspace)) continue
    const origin = origins.get(workspace)!
    console.error(
      `✗ stale entry: ${workspace} is declared in ${origin} but no longer declares test:coverage`,
    )
    console.error(
      `  → remove it from ${origin.split(':', 1)[0]} (or restore its test:coverage script)`,
    )
    failed = true
  }
  if (failed) refuse('\ntest-coverage: FAILED (coverage bar membership drifted)')
  return { order, origins }
}

function partitions(origins: Map<string, string>, isProductApp: Ownership): Map<string, string> {
  const counts = new Map<string, string>()
  function declare(raw: string, product: boolean): void {
    const parts = fields(raw)
    if (!parts.length) return
    if (parts.length !== 2) refuse('test-coverage: malformed partition declaration')
    const [workspace, count] = parts
    if (
      !/^apps\/[A-Za-z0-9._-]+$/.test(workspace) ||
      /\/\.{1,2}$/.test(workspace) ||
      !/^[234]$/.test(count) ||
      counts.has(workspace) ||
      !origins.has(workspace)
    ) {
      refuse(`test-coverage: invalid, duplicate, or stale partition: ${workspace} ${count}`)
    }
    if (product && !isProductApp(workspace)) {
      refuse(
        `test-coverage: ${PARTITIONS_FILE} declares Product Apps only, not ${workspace}; Kit partitions live in ${SELF}`,
      )
    }
    counts.set(workspace, count)
  }
  for (const entry of COVERAGE_PARTITIONS) declare(entry, false)
  const product = optionalStat(PARTITIONS_FILE)
  if (product) {
    if (!product.isFile()) refuse('test-coverage: invalid partitions file')
    for (const raw of readFileSync(PARTITIONS_FILE, 'utf8').replaceAll('\0', '').split('\n'))
      declare(raw, true)
  }
  return counts
}

function changedOrder(base: string, order: string[]): string[] {
  const diff = spawnSync('git', ['diff', '--name-only', `${base}...HEAD`], {
    encoding: 'utf8',
    stdio: ['inherit', 'pipe', 'inherit'],
    maxBuffer: Infinity,
  })
  if (diff.status !== 0) refuse(`test-coverage: cannot read changes from ${base}`)
  const picked = new Set<string>()
  for (const file of diff.stdout.split('\n')) {
    if (!file) continue
    const match = /^(apps\/[^/]+)\//.exec(file)
    if (!match) return order // Package/root change: keep the full bar.
    picked.add(match[1])
  }
  if (!picked.size) return order
  const narrowed = order.filter((workspace) => picked.delete(workspace))
  if (picked.size)
    refuse('test-coverage: changed files match no coverage workspace; refusing to skip the bar')
  return narrowed
}

function exited(child: ChildProcess, onError: (error: Error) => void): Promise<boolean> {
  const { promise, resolve } = Promise.withResolvers<boolean>()
  child.once('error', (error) => {
    onError(error)
    resolve(false)
  })
  child.once('exit', (code) => resolve(code === 0))
  return promise
}

async function runAndLog(command: string[], cwd: string, log: string): Promise<boolean> {
  // Pass the same pipe to both descriptors for the original stream order. Check
  // each status independently (equivalent to the Bash pipeline's pipefail).
  const tee = spawn('tee', [log], { stdio: ['pipe', 'inherit', 'inherit'] })
  const teeDone = exited(tee, (error) => console.error(`tee: ${error.message}`))
  if (!tee.pid) return teeDone // No pipe was opened; fail this workspace without running unlogged coverage.
  const pipe = tee.stdin
  pipe.on('error', () => {}) // tee's failing status already reports a closed pipe.
  const child = spawn(command[0], command.slice(1), {
    cwd,
    env: { ...process.env, PWD: cwd },
    stdio: ['inherit', pipe, pipe],
  })
  const ok = await exited(child, (error) => {
    const message = `${command[0]}: ${error.message}`
    if (existsSync(cwd)) pipe.write(`${message}\n`)
    else console.error(message)
  })
  pipe.end()
  const teeOk = await teeDone
  return ok && teeOk
}

function coverageCommand(
  dir: string,
  kitApps: Set<string>,
  part?: string,
  blob?: string,
): string[] {
  const command = ['bunx', 'vitest', 'run', '--coverage']
  if (part) {
    if (!blob) refuse('missing blob path')
    return [
      ...command,
      `--shard=${part}`,
      '--reporter=default',
      '--reporter=blob',
      `--outputFile.blob=${blob}`,
      '--coverage.thresholds.lines=0',
      '--coverage.thresholds.functions=0',
      '--coverage.thresholds.branches=0',
      '--coverage.thresholds.statements=0',
    ]
  }
  if (dir.startsWith('apps/') && !kitApps.has(`${dir}/`)) {
    return ['node', join(ROOT, 'scripts/kit/root-gate-coverage-floors.ts'), dir]
  }
  return command
}

async function runWorkspace(dir: string, name: string, command: string[]): Promise<boolean> {
  const cwd = join(ROOT, dir)
  const temp = mkdtempSync(join(process.env.TMPDIR || '/tmp', 'kit-coverage-'))
  const log = join(temp, 'run.log')
  try {
    writeFileSync(log, '', { mode: 0o600 })
    const ok = await runAndLog(command, cwd, log)
    if (
      spawnSync('grep', ['-Fq', 'Excluding it from coverage.', log], {
        stdio: ['ignore', 'ignore', 'inherit'],
      }).status === 0
    ) {
      console.error(`✗ ${name} silently excluded a file from coverage`)
      return false
    }
    return ok
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

async function runCoverage(order: string[]): Promise<void> {
  const { COVERAGE_PART: part, COVERAGE_BLOB: blob } = process.env
  // Ownership is independent of tiers. Short parts defer floors to merge.
  // Load enrollment only for execution: the inventory can run standalone.
  const kitApps = part
    ? new Set<string>()
    : (await import('./root-gate-enrollment')).kitAppPrefixes(ROOT)
  console.log('→ Cleaning coverage/')
  rmSync('coverage', { recursive: true, force: true })
  mkdirSync('coverage', { recursive: true })
  let failed = false
  for (const dir of order) {
    const name = basename(dir)
    console.log(
      `\n════════════════════════════════════════\n coverage: ${name} (${dir})\n════════════════════════════════════════`,
    )
    if (await runWorkspace(dir, name, coverageCommand(dir, kitApps, part, blob)))
      console.log(`✓ ${name}`)
    else {
      console.error(`✗ ${name} FAILED`)
      failed = true
    }
  }
  console.log('')
  spawnSync(
    process.execPath,
    [
      '--no-env-file',
      '--config=config/kit/bunfig.gates.toml',
      'scripts/kit/print-coverage-summary.ts',
    ],
    { stdio: 'inherit' },
  )
  console.log('')
  if (failed) refuse('test-coverage: FAILED (see thresholds / failing suites above)')
  console.log(
    'test-coverage: OK\nHTML reports: coverage/<package>/index.html\nOpen e.g.:  coverage/example-api/index.html',
  )
}

function narrow(order: string[], only?: string, base?: string): string[] {
  if (only && base)
    refuse('test-coverage: COVERAGE_ONLY and COVERAGE_CHANGED_BASE are mutually exclusive')
  if (base) return changedOrder(base, order)
  if (!only) return order
  if (!/^(apps|packages)\/[A-Za-z0-9._-]+$/.test(only))
    refuse(`test-coverage: COVERAGE_ONLY ${only} is not a workspace path`)
  if (!order.includes(only))
    refuse(`test-coverage: COVERAGE_ONLY ${only} is not in the coverage order`)
  return [only]
}

async function main(): Promise<void> {
  process.chdir(ROOT)
  process.env.PWD = ROOT
  const env = process.env
  // The Kit seam works even without manifests or Product declarations.
  if (env.COVERAGE_LIST_KIT === '1') {
    console.log(kitOrder.join('\n'))
    return
  }
  const isProductApp = await productOwnership()
  const resolved = resolveOrder(isProductApp)
  const counts = partitions(resolved.origins, isProductApp)
  let { order } = resolved
  if (env.COVERAGE_LIST_PARTS === '1') {
    for (const workspace of order) {
      if (counts.has(workspace)) console.log(`${workspace} ${counts.get(workspace)}`)
    }
    return
  }
  order = narrow(order, env.COVERAGE_ONLY, env.COVERAGE_CHANGED_BASE)
  if (env.COVERAGE_LIST_ONLY === '1') console.log(order.join('\n'))
  else await runCoverage(order)
}

await main()
