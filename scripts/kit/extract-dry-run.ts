#!/usr/bin/env bun
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { type Program, parseSync, Visitor } from 'oxc-parser'
import { command, ExitStatus, lifecycleMain, pathText } from './lib/extract-process'
import { loadKitApps } from './lib/kit-apps.ts'
import { runtimeExtension, shippingSource } from './root-gate-better-auth-source'

const gateRoot = resolve(import.meta.dir, '../..')
const bunFlags = [
  '--no-env-file',
  `--config=${gateRoot}/config/kit/bunfig.gates.toml`,
  '--no-install',
]
const zones = 'config/kit/zero-edit-zones.json'
const axial = 'docs/kit/architecture/adr/0001-primary-axis-packages-compose-apps.md'
const packages = [
  'core',
  'types',
  'auth',
  'db',
  'storage',
  'ui',
  'email',
  'mcp',
  'flows',
  'tasks',
  'comments',
  'notifications',
  'slack',
  'api-client',
  'i18n',
  'changelog',
  'production-alerts',
  'otel',
]
const composition = [
  [
    'example-api',
    [
      'core',
      'auth',
      'db',
      'storage',
      'changelog',
      'email',
      'flows',
      'tasks',
      'comments',
      'notifications',
      'slack',
      'otel',
      'production-alerts',
    ],
  ],
  ['mcp-example', ['mcp']],
  ['example-alerts', ['production-alerts']],
  ['example-web', ['ui', 'types', 'i18n', 'changelog', 'api-client', 'auth']],
] as const

function fail(message: string): never {
  console.error(message)
  throw new ExitStatus(1)
}

function isDirectory(path: string) {
  return statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false
}

function names(dir: string) {
  return readdirSync(dir, { encoding: 'buffer' }).map(pathText)
}

async function search(pattern: string, ...targets: string[]) {
  const rg = Bun.which('rg')
  return (
    (
      await (rg
        ? command(rg, ['-q', pattern, ...targets])
        : command('grep', [
            '-RIqE',
            '--exclude-dir=node_modules',
            '--exclude-dir=.git',
            '-e',
            pattern,
            ...targets,
          ]))
    ).code === 0
  )
}

const changelogSpecifiers = ['@kit/changelog', '@kit/changelog/server', '@kit/changelog/react']
function isStaticChangelogImport(node: Program['body'][number]) {
  if (!('source' in node && node.source && changelogSpecifiers.includes(node.source.value)))
    return false
  switch (node.type) {
    case 'ImportDeclaration':
      return (
        node.importKind !== 'type' &&
        (node.specifiers.length === 0 ||
          node.specifiers.some((s) => s.type !== 'ImportSpecifier' || s.importKind !== 'type'))
      )
    case 'ExportNamedDeclaration':
      return (
        node.exportKind !== 'type' &&
        (node.specifiers.length === 0 || node.specifiers.some((s) => s.exportKind !== 'type'))
      )
    case 'ExportAllDeclaration':
      return node.exportKind !== 'type'
    default:
      return false
  }
}

function fileImportsChangelog(path: string) {
  const { program, errors } = parseSync(path, readFileSync(path, 'utf8'))
  if (errors.length) return false
  if (program.body.some(isStaticChangelogImport)) return true
  let found = false
  new Visitor({
    ImportExpression({ source }) {
      found ||=
        source.type === 'Literal' &&
        typeof source.value === 'string' &&
        changelogSpecifiers.includes(source.value)
    },
  }).visit(program)
  return found
}

function hasChangelogRuntimeImport(src: string): boolean {
  if (!isDirectory(src)) return false
  function hasImport(dir: string, relative = ''): boolean {
    for (const name of names(dir)) {
      const path = join(dir, name)
      const entry = lstatSync(path)
      const sourcePath = join(relative, name)
      if (entry.isDirectory() && shippingSource(`${sourcePath}/`) && hasImport(path, sourcePath))
        return true
      if (
        entry.isFile() &&
        runtimeExtension.test(sourcePath) &&
        shippingSource(sourcePath) &&
        fileImportsChangelog(path)
      )
        return true
    }
    return false
  }
  return hasImport(src)
}

function checkOrphans() {
  const files: string[] = []
  function walk(dir: string) {
    if (!existsSync(dir)) return
    for (const name of names(dir)) {
      if (['node_modules', '.git', 'dist', 'coverage'].includes(name)) continue
      const path = join(dir, name)
      if (lstatSync(path).isDirectory()) walk(path)
      else if (/\.(ts|tsx|js|mjs|cjs|json|md)$/.test(name)) files.push(path)
    }
  }
  walk('apps')
  const orphans: string[] = []
  for (const dir of names('packages')) {
    if (!lstatSync(join('packages', dir)).isDirectory()) continue
    const manifest = join('packages', dir, 'package.json')
    if (!existsSync(manifest)) continue
    const { name } = JSON.parse(readFileSync(manifest, 'utf8'))
    if (
      name &&
      !files.some((path) => {
        try {
          return readFileSync(path, 'utf8').includes(name)
        } catch {
          return false
        }
      })
    )
      orphans.push(`${name} (packages/${dir})`)
  }
  return orphans
}

async function classifyTree() {
  const root = process.env.EXTRACT_ROOT || gateRoot
  if (process.platform === 'linux') {
    const originalEnv = readFileSync('/proc/self/environ').toString('latin1').split('\0')
    for (const name of ['EXTRACT_ROOT=', 'EXTRACT_HARNESS_SENTINEL=']) {
      const entry = originalEnv.find((entry) => entry.startsWith(name))
      if (entry !== undefined) pathText(Buffer.from(entry.slice(name.length), 'latin1'))
    }
  }
  const previousDir = process.cwd()
  try {
    process.chdir(root)
  } catch (error) {
    fail(
      `${process.argv[1]}: line 18: cd: ${root}: ${(error as NodeJS.ErrnoException).code === 'ENOENT' ? 'No such file or directory' : (error as Error).message}`,
    )
  }
  process.env.OLDPWD = process.env.PWD || previousDir
  process.env.PWD = resolve(previousDir, root)
  process.env.ROOT = root
  process.env.EXTRACT_MODE ||= ''
  process.env.EXTRACT_HARNESS_SENTINEL ||= ''
  // Resolve the classifier from the selected tree, not from the gate tooling.
  const classified = await command('bun', [...bunFlags, '-'], {
    output: 'capture',
    input: `import { resolveTreeIdentity } from './scripts/kit/resolve-tree-identity.ts'
const { mode, identity, classifiedMode } = resolveTreeIdentity({
  root: process.env.ROOT,
  modeEnv: process.env.EXTRACT_MODE || '',
  harnessSentinel: process.env.EXTRACT_HARNESS_SENTINEL || '',
})
console.log(\`mode=\${mode} identity=\${identity || '(none)'} classified=\${classifiedMode}\`)
`,
  })
  if (classified.code !== 0) fail('extract-dry-run: tree identity resolution failed')
  const identityLine = classified.bytes.toString().replace(/\n+$/, '')
  const mode = /^mode=([^ ]*)/.exec(identityLine)?.[1] ?? ''
  const identity = /.*identity=([^ ]*)/.exec(identityLine)?.[1] ?? ''
  const classifiedMode = /.*classified=([^ ]*)/.exec(identityLine)?.[1] ?? ''
  console.log(
    `== extract-dry-run: mode=${mode} identity=${identity} classified=${classifiedMode} ==`,
  )
  return mode
}

function checkTreeSanity() {
  console.log('== extract-dry-run: tree sanity ==')
  for (const path of [
    'package.json',
    'turbo.jsonc',
    'biome.json',
    ...packages.map((name) => `packages/${name}/package.json`),
    axial,
    zones,
    'scripts/kit/check-zero-edit-zones.ts',
  ])
    if (!existsSync(path)) fail(`MISSING: ${path}`)

  if (!existsSync('tools')) return
  if (!isDirectory('tools'))
    fail('extract-dry-run: tools must not exist as a non-directory (ADR-0009 D2)')
  // The Bash find command did not follow a tools symlink.
  if (!lstatSync('tools').isDirectory()) return
  let first: Buffer | undefined
  try {
    first = readdirSync('tools', { encoding: 'buffer' })[0]
  } catch {
    fail('extract-dry-run: tools/ scan failed (ADR-0009 D2)')
  }
  if (first)
    fail(
      `extract-dry-run: tools/ must stay empty (ADR-0009 D2); found tools/${pathText(first).replace(/\n+$/, '')}`,
    )
}

async function checkApps(mode: string, kitApps: string[]) {
  if (mode !== 'kit' && mode !== 'product') fail(`extract-dry-run: unresolved tree mode '${mode}'`)
  console.log(
    mode === 'kit'
      ? '== extract-dry-run: product-app allowlist (kit mode) =='
      : '== extract-dry-run: product apps (product mode) ==',
  )
  let productFound = false
  for (const name of await sortedAppDirectories()) {
    // A directory name is a single record even when it contains a newline.
    const reserved = name === 'example-web-branded'
    const kitApp = kitApps.includes(name)
    if (mode === 'kit' && (reserved || !kitApp))
      fail(`UNEXPECTED app (not in kit allowlist): apps/${name}`)
    if (reserved) fail(`UNEXPECTED app (reserved kit name, not yet extracted): apps/${name}`)
    if (!kitApp) {
      productFound = true
      console.log(`NOTE: product app present (expected on product tree): apps/${name}`)
    }
  }
  if (mode === 'kit') console.log('NOTE: kit tree — no product apps under apps/')
  else if (!productFound)
    console.log('NOTE: product tree with kit examples only (no product apps yet)')
}

async function sortedAppDirectories() {
  if (!lstatSync('apps', { throwIfNoEntry: false })?.isDirectory()) return []
  const dirs = names('apps').filter((name) => lstatSync(join('apps', name)).isDirectory())
  const ordered = await command('sort', ['-z'], {
    input: dirs.map((name) => `${name}\0`).join(''),
    output: 'capture',
  })
  if (ordered.code !== 0) fail('extract-dry-run: apps/ sort failed')
  return ordered.bytes.toString().split('\0').slice(0, -1)
}

function checkStarterScope() {
  console.log('== extract-dry-run: starter scope (ADR-0022) ==')
  let starterSets = '(unreadable manifest)'
  try {
    const { sets } = JSON.parse(readFileSync('apps/starter-api/kit-schema-manifest.json', 'utf8'))
    if (Array.isArray(sets) && sets.length === 2 && sets.includes('core') && sets.includes('audit'))
      starterSets = 'ok'
    else starterSets = JSON.stringify(sets ?? null)
  } catch {
    // Match the original manifest failure diagnostic.
  }
  if (starterSets !== 'ok')
    fail(
      `extract-dry-run: apps/starter-api must sync only the core and audit schema sets (ADR-0022); found ${starterSets}`,
    )
}

async function checkComposition(carried: string[]) {
  console.log('== extract-dry-run: every package imported by an example ==')
  for (const [app, required] of composition) {
    if (!carried.includes(app)) {
      console.log(`extract-dry-run: skipped import proof for omitted Kit App ${app}`)
      continue
    }
    for (const name of required) {
      if (name === 'changelog') {
        if (!hasChangelogRuntimeImport(`apps/${app}/src`))
          fail(`${app} must import @kit/changelog at runtime from shipped src/ code`)
      } else if (!(await search(`@kit/${name}`, `apps/${app}`)))
        fail(`${app} must import @kit/${name}`)
    }
  }
}

function checkPackageUse() {
  console.log('== extract-dry-run: no orphan workspace packages (optional hard-fail) ==')
  let orphans: string[]
  try {
    orphans = checkOrphans()
  } catch (error) {
    console.error(error)
    fail('extract-dry-run: orphan check helper failed (exit 1)')
  }
  for (const orphan of orphans) console.error(`ORPHAN package (no apps/ importer): ${orphan}`)
  if (orphans.length && (process.env.EXTRACT_ORPHAN_FAIL || '1') === '1')
    fail('extract-dry-run: orphan packages failed (set EXTRACT_ORPHAN_FAIL=0 to warn only)')
}

async function checkRepositoryContracts() {
  if (!(await search('config/tsconfig.base.json', 'apps', 'packages')))
    fail('tsconfig must extend packages/config/tsconfig.base.json')
  if ((await command('grep', ['-q', 'axial: true', axial])).code !== 0)
    fail('Axial ADR missing axial: true')
  if (
    !statSync('docs/kit/architecture/adr/0002-session-hmac-interim-vs-better-auth.md', {
      throwIfNoEntry: false,
    })?.isFile()
  )
    fail('MISSING: ADR-0002 session HMAC interim')
}

async function run() {
  const mode = await classifyTree()
  checkTreeSanity()
  const { apps, carried, omitted } = loadKitApps(process.cwd())
  await checkApps(mode, apps)
  if (carried.includes('starter-api')) checkStarterScope()
  else console.log('extract-dry-run: skipped starter schema check for omitted Kit App starter-api')
  console.log('== extract-dry-run: banlist (packages + kit apps only) ==')
  const ban = await command('bun', [...bunFlags, 'scripts/kit/check-banned-strings.ts'])
  if (ban.code !== 0) throw new ExitStatus(ban.code)
  await checkComposition(carried)
  if (omitted.length === 0) checkPackageUse()
  else
    console.log(
      `extract-dry-run: skipped Package orphan scan with omitted Kit Apps ${omitted.join(', ')}`,
    )
  await checkRepositoryContracts()

  console.log('== extract-dry-run: residency (kit tables + org policy) ==')
  const residency = await command('bun', [...bunFlags, 'scripts/kit/extract-residency.ts'])
  if (residency.code !== 0) throw new ExitStatus(residency.code)
  console.log('== extract-dry-run: temp compose proof (typecheck + org 200/404) ==')
  const proof = await command('bun', [...bunFlags, 'scripts/kit/extract-compose-proof.ts'])
  if (proof.code !== 0) throw new ExitStatus(proof.code)
  console.log(`extract-dry-run: OK (mode=${mode})`)
}

await lifecycleMain(run)
