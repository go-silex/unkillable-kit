import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { type Node, parseSync, Visitor } from 'oxc-parser'
import { readKitRoster } from './lib/kit-apps'
import { gateEnv, gateFlags, recipeTasks, rootGateLaunch } from './root-gate-recipe'

const kitRoot = join(import.meta.dirname, '../..')
const kitScripts = join(kitRoot, 'scripts/kit')
const { scripts, packageManager }: { scripts: Record<string, string>; packageManager: string } =
  JSON.parse(readFileSync(join(kitRoot, 'package.json'), 'utf8'))

const scannerRoots = [
  'ACTIONS_PIN_ROOT',
  'ADR_FRONTMATTER_ROOT',
  'BUN_VERSION_ROOT',
  'DEBT_ROOT',
  'DOC_HYGIENE_ROOT',
  'EXTRACT_ROOT',
  'IMPORT_BOUNDARY_ROOT',
  'LOCK_PROVENANCE_ROOT',
  'LOCK_RANGES_ROOT',
  'MIGRATIONS_CONTRACT_ROOT',
  'QUALIFIED_REFS_ROOT',
  'STACK_CONTRACT_ROOT',
  'TSCONFIG_ORPHANS_ROOT',
  'TS_MAJOR_ROOT',
  'WRANGLER_MIG_ROOT',
  'ZERO_EDIT_ROOT',
  'ROOT',
  'FUTURE_SCANNER2_ROOT',
]

// Independent of the production strip list: the regressions must fail on the previous runner.
const qualityOverrides = [
  'QG_FILE_LENGTH_DISABLE',
  'QG_FILE_MODE',
  'QG_FILE_MAX',
  'QG_FILE_ROOTS',
  'QG_FILE_EXEMPTIONS',
  'QG_FILE_PRODUCT_EXEMPTIONS',
  'QG_FILE_HARNESS_SENTINEL',
  'QG_FOLDER_SIZE_DISABLE',
  'QG_FOLDER_MAX',
  'QG_FILE_METRIC',
  'QG_EXEMPT_UNIT',
  'QG_LICENSE_ROOT',
  'QG_FOLDER_ROOTS',
  'QG_FOLDER_EXEMPTIONS',
  'QG_FOLDER_PRODUCT_EXEMPTIONS',
  'QG_FUTURE_OVERRIDE',
]
const settingOverrides = [
  'DEBT_UNTAGGED_MODE',
  'DEBT_EXPIRY_MODE',
  'DEBT_EXPIRY_MONTHS',
  'EXTRACT_ORPHAN_FAIL',
  'EXTRACT_MODE',
  'EXTRACT_HARNESS_SENTINEL',
  'ZERO_EDIT_ZONES_FILE',
  'ZERO_EDIT_MODE',
  'ZERO_EDIT_HARNESS_SENTINEL',
  'RIPGREP_CONFIG_PATH',
  'STAGED_NUL',
]
const gitOverrides = [
  'GIT_GRAFT_FILE',
  'GIT_REPLACE_REF_BASE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
]

function gateRecipes(taskScripts: Record<string, string>) {
  return Object.fromEntries(
    Object.entries(taskScripts).filter(([, command]) =>
      /\bscripts\/kit\/root-gate\.ts(?=\s|$)/.test(command),
    ),
  )
}

function gateCommands(taskScripts: Record<string, string>) {
  const tasks = Object.values(gateRecipes(taskScripts)).flatMap(recipeTasks)
  return taskCommands(tasks, taskScripts)
}

function* taskCommands(tasks: string[], taskScripts: Record<string, string>) {
  const seen = new Set<string>()
  const pending = [...tasks]
  const invocation = /\b(?:bun|npm|pnpm)(?:\s+--[\w.=/:-]+)*\s+run\s+['"]?([\w:-]+)(?=['"\s;&|]|$)/g
  for (const task of pending) {
    if (seen.has(task)) continue
    seen.add(task)
    const command = taskScripts[task]
    assert.ok(command, `Missing gate script: ${task}`)
    yield command
    for (const [, alias] of command.matchAll(invocation)) {
      if (Object.hasOwn(taskScripts, alias)) pending.push(alias)
    }
  }
}

function* scannerSourcePaths() {
  const commands = [...gateCommands(scripts)].join('\n')
  const paths = new Set(
    [...commands.matchAll(/\bscripts\/kit\/([\w./-]+\.(?:sh|[cm]?[jt]sx?))\b/g)].map(
      ([, path]) => path,
    ),
  )
  // Include scanner helpers and scanners introduced before their tasks join the recipe.
  for (const entry of readdirSync(kitScripts, { recursive: true, withFileTypes: true })) {
    if (entry.isFile() && /^(?:check[-_]|extract-)[\w.-]+\.(?:sh|[cm]?[jt]sx?)$/.test(entry.name)) {
      if (!entry.name.includes('.test.')) {
        paths.add(relative(kitScripts, join(entry.parentPath, entry.name)))
      }
    }
  }
  paths.add('resolve-tree-identity.ts')
  for (const file of portedScannerSources) paths.add(file)
  // Fixture sources are not current-tree scanners; test:coverage is a real task.
  for (const path of paths) {
    if (path !== 'test-coverage.ts' && /(?:^test-|\.test\.)/.test(path)) paths.delete(path)
  }
  yield* paths
}

function* scriptEnvReads(source: string) {
  const properties =
    /\b(?:process|Bun)(?:\s*\.\s*env\b|\s*\[\s*['"]env['"]\s*\])\s*(?:\??\.\s*(\w+)|(?:\?\.\s*)?\[\s*([^\]]+?)\s*\])/g
  for (const [, dot, bracket] of source.matchAll(properties)) {
    yield dot ?? bracket.match(/^(['"`])(\w+)\1$/)?.[2] ?? '<computed>'
  }
  for (const [, alias] of source.matchAll(
    /\bconst\s+(\w+)\s*=\s*(?:process|Bun)\.env\s*(?=;|\n)/g,
  )) {
    const accesses = new RegExp(`\\b${alias}(?:\\.([A-Z][A-Z0-9_]+)|\\[([^\\]]+)\\])`, 'g')
    for (const [, dot, bracket] of source.matchAll(accesses)) {
      yield dot ?? bracket.match(/^(['"`])(\w+)\1$/)?.[2] ?? '<computed>'
    }
  }
  const destructuring = /\{([^{}]*)\}\s*=\s*(?:process|Bun)\s*\.\s*env\b/g
  const key = /(?:^|,)\s*(?:['"]?(\w+)['"]?|(\[[^\]]+\]))\s*(?=[:,=]|$)/g
  for (const [, properties] of source.matchAll(destructuring)) {
    for (const [, name] of properties.matchAll(key)) yield name ?? '<computed>'
  }
}

const portedScannerSources: readonly string[] = [
  'check-banned-strings.ts',
  'check-typescript-major.ts',
  'check-zero-edit-zones.ts',
  'deny-upstream-push.ts',
  'lib/physical-path.ts',
  'pre-push-validate.ts',
]

function envLiteral(node: Node | undefined): string | undefined {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) {
    return node.quasis[0].value.cooked ?? undefined
  }
}

function memberKey(node: Extract<Node, { type: 'MemberExpression' }>): string | undefined {
  if (!node.computed && node.property.type === 'Identifier') return node.property.name
  return envLiteral(node.property)
}

type Member = Extract<Node, { type: 'MemberExpression' }>

function isProcess(node: Node): boolean {
  return node.type === 'Identifier' && node.name === 'process'
}

function isGlobalProcess(node: Member): boolean {
  return (
    node.object.type === 'Identifier' &&
    (node.object.name === 'globalThis' || node.object.name === 'global') &&
    memberKey(node) === 'process'
  )
}

function isRuntime(node: Node): boolean {
  return (
    isProcess(node) ||
    (node.type === 'Identifier' && node.name === 'Bun') ||
    (node.type === 'MetaProperty' && node.meta.name === 'import' && node.property.name === 'meta')
  )
}

function isEnvNamespace(node: Node): node is Member {
  return (
    node.type === 'MemberExpression' &&
    isRuntime(node.object) &&
    !(node.computed && isProcess(node.object)) &&
    memberKey(node) === 'env'
  )
}

function astShape(node: Node): string {
  return JSON.stringify(node, (key, value) =>
    key === 'start' || key === 'end' || key === 'raw' ? undefined : value,
  )
}

// Only these exact top-level statements may use the namespace. Git checks an open-ended
// key family; zero-edit exports fixed values, and pre-push forwards with one bounded override.
const namespaceStatements = new Map(
  [
    [
      'lib/physical-path.ts',
      `export function assertGitEnv(): void {
        for (const [name, value] of Object.entries(process.env)) {
          if (name.startsWith('GIT_') && value !== undefined && !matchesOriginalEnvValue(name, value)) {
            throw new Error(\`non-UTF-8 path in \${name}\`)
          }
        }
      }`,
    ],
    [
      'pre-push-validate.ts',
      `function laneEnv(affinity: LaneAffinity | null) {
        const requested = process.env.VITEST_MAX_WORKERS
        if (!(affinity && requested)) return
        const ceiling = affinity.processors - 1
        if (Number.parseInt(requested, 0) > ceiling) {
          return { ...process.env, VITEST_MAX_WORKERS: String(ceiling) }
        }
      }`,
    ],
    [
      'check-zero-edit-zones.ts',
      `Object.assign(process.env, {
        ROOT: root,
        PWD: root,
        ZONES_FILE: zonesFile,
        CHECKER_DIR: checkerDir,
        ZERO_EDIT_MODE: modeEnv,
        ZERO_EDIT_HARNESS_SENTINEL: sentinel,
        ZERO_EDIT_DEPENDABOT_PREFLIGHT: preflightArg,
      })`,
    ],
  ].map(([path, source]) => [path, astShape(parseSync(path, source).program.body[0])]),
)

function markWrite(node: Node, targets: Set<Node>) {
  switch (node.type) {
    case 'MemberExpression':
      targets.add(node)
      break
    case 'ChainExpression':
    case 'TSAsExpression':
    case 'TSNonNullExpression':
    case 'TSSatisfiesExpression':
    case 'TSTypeAssertion':
      markWrite(node.expression, targets)
      break
    case 'ObjectPattern':
    case 'ArrayPattern':
      markPatternWrites(node, targets)
      break
    case 'AssignmentPattern':
      markWrite(node.left, targets)
      break
    case 'RestElement':
      markWrite(node.argument, targets)
      break
  }
}

function markPatternWrites(
  node: Extract<Node, { type: 'ObjectPattern' | 'ArrayPattern' }>,
  targets: Set<Node>,
) {
  if (node.type === 'ObjectPattern') {
    for (const item of node.properties) {
      markWrite(item.type === 'RestElement' ? item.argument : item.value, targets)
    }
  } else {
    for (const item of node.elements) if (item) markWrite(item, targets)
  }
}

function portEnvReads(source: string, path = 'scanner.ts'): string[] {
  const { program, errors } = parseSync(path, source)
  assert.deepEqual(errors, [], `Cannot audit unparseable scanner ${path}`)
  const reads: string[] = []
  const usedRuntimes = new Set<Node>()
  const usedNamespaces = new Set<Node>()
  const writeTargets = new Set<Node>()
  function checkProcessModule(source: Node | null | undefined) {
    const specifier = envLiteral(source ?? undefined)
    if (specifier === 'node:process' || specifier === 'process') reads.push('<computed>')
  }
  const checkModuleSource = ({ source }: { source: Node | null }) => checkProcessModule(source)

  const exception = namespaceStatements.get(path)
  const statement = exception && program.body.find((node) => astShape(node) === exception)
  if (statement) {
    new Visitor({
      MemberExpression(node) {
        if (isEnvNamespace(node)) usedNamespaces.add(node)
      },
    }).visit({ ...program, body: [statement] })
  }

  new Visitor({
    ImportDeclaration: checkModuleSource,
    ImportExpression: checkModuleSource,
    ExportNamedDeclaration: checkModuleSource,
    ExportAllDeclaration: checkModuleSource,
    TSImportType: checkModuleSource,
    TSExternalModuleReference(node) {
      checkProcessModule(node.expression)
    },
    AssignmentExpression(node) {
      markWrite(node.left, writeTargets)
    },
    UpdateExpression(node) {
      markWrite(node.argument, writeTargets)
    },
    UnaryExpression(node) {
      if (node.operator === 'delete') markWrite(node.argument, writeTargets)
    },
    ForInStatement(node) {
      markWrite(node.left, writeTargets)
    },
    ForOfStatement(node) {
      markWrite(node.left, writeTargets)
    },
    Property(node) {
      if (!(node.computed || node.shorthand)) usedRuntimes.add(node.key)
    },
    MemberExpression(node) {
      if (!node.computed) usedRuntimes.add(node.property)
      if (isRuntime(node.object)) {
        usedRuntimes.add(node.object)
        if (node.computed && (isProcess(node.object) || memberKey(node) === undefined)) {
          reads.push('<computed>')
        }
      }
      if (isEnvNamespace(node.object)) {
        usedNamespaces.add(node.object)
        reads.push(writeTargets.has(node) ? '<computed>' : (memberKey(node) ?? '<computed>'))
      }
    },
    'MemberExpression:exit'(node) {
      if (isGlobalProcess(node)) reads.push('<computed>')
      if (isEnvNamespace(node) && !usedNamespaces.has(node)) reads.push('<computed>')
    },
    Identifier(node) {
      if (isRuntime(node) && !usedRuntimes.has(node)) reads.push('<computed>')
    },
    MetaProperty(node) {
      if (isRuntime(node) && !usedRuntimes.has(node)) reads.push('<computed>')
    },
    CallExpression(node) {
      const helper = node.callee
      if (helper.type === 'Identifier' && helper.name === 'require') {
        checkProcessModule(node.arguments[0])
      }
      if (
        helper.type === 'Identifier' &&
        /^(?:checkedEnvPath|envPath|validEnvPath)$/.test(helper.name)
      ) {
        reads.push(envLiteral(node.arguments[0]) ?? '<computed>')
      }
    },
  }).visit(program)
  return reads
}

function* shellEnvReads(source: string) {
  const assigned = new Set<string>()
  for (const line of source.split('\n')) {
    if (/^\s*#/.test(line)) continue
    for (const [, name] of line.matchAll(/(?<!\\)\$(?:\{)?([A-Z][A-Z0-9_]+)\b/g)) {
      if (!assigned.has(name)) yield name
    }
    if (/\$\{!\w+(?=[}:+=?-])/.test(line)) yield '<computed>'
    const assignment = /^\s*(?:export\s+|declare\s+-\w+\s+)?([A-Z][A-Z0-9_]+)(?:=|\s*$)/.exec(line)
    if (assignment) assigned.add(assignment[1])
  }
}

function inheritedEnvReads(path: string) {
  const source = readFileSync(join(kitScripts, path), 'utf8')
  const runtime = ['HOME', 'PATH', 'TMPDIR'] // b: standard runtime locations
  if (portedScannerSources.includes(path)) return portEnvReads(source, path)
  const reads = [...scriptEnvReads(source)]
  if (path.endsWith('.sh')) {
    runtime.push('BASH_REMATCH', 'BASH_SOURCE', 'PWD', 'RANDOM')
    reads.push(...shellEnvReads(source))
  }
  return reads.filter((name) => !runtime.includes(name))
}

type AllowedReason = `${'a' | 'b' | 'c' | 'd' | 'e'}: ${string}`

// a: locally assigned, b: runtime, c: validated identity, d: tightens,
// e: fixed or checked by the task/recipe before the read can affect the gate.
function scannerPolicyIsReviewed() {
  const allowed: Record<string, AllowedReason> = {
    'check-banned-strings.ts:ZERO_EDIT_ROOT': 'e: Root gate strips checkout overrides.',
    'check-typescript-major.ts:TS_MAJOR_ROOT': 'e: Root gate strips checkout overrides.',
    'check-zero-edit-zones.ts:ZERO_EDIT_ROOT': 'e: Root gate strips checkout overrides.',
    'check-zero-edit-zones.ts:ZERO_EDIT_ZONES_FILE': 'e: Root gate strips policy overrides.',
    'check-zero-edit-zones.ts:ZERO_EDIT_MODE': 'e: Root gate strips harness overrides.',
    'check-zero-edit-zones.ts:ZERO_EDIT_HARNESS_SENTINEL': 'e: Root gate strips harness overrides.',
    'check-zero-edit-zones.ts:ZERO_EDIT_BASE_REF': 'd: any nonempty value fails closed.',
    'check-zero-edit-zones.ts:GITHUB_REPOSITORY': 'c: CI identity paired with the marker.',
    'deny-upstream-push.ts:DENY_UPSTREAM_URL_SUBSTRINGS': 'd: only adds denied URLs.',
    'lib/physical-path.ts:PATH': 'b: ordered executable lookup and child runtime location.',
    'lib/physical-path.ts:PWD': 'b: used only when it names the actual working directory.',
    'lib/physical-path.ts:CDPATH': 'd: rejects ambiguous directory operands.',
    'lib/physical-path.ts:SHELLOPTS': 'd: rejects ambiguous physical-mode overrides.',
    'pre-push-validate.ts:GITHUB_ACTIONS': 'd: hosted runs retain full coverage.',
    'pre-push-validate.ts:TMPDIR': 'b: scratch location for parallel lane output.',
    'pre-push-validate.ts:VITEST_MAX_WORKERS': 'b: worker limit capped by lane affinity.',
    'resolve-tree-identity.ts:GITHUB_REPOSITORY': 'c: CI identity paired with the marker.',
    'extract-compose-proof.ts:KIT_MIG_DIR': 'a: set for the proof child from the tree root.',
    'check-lock-ranges.ts:ROOT_GATE_INVOKER_BUN_OPTIONS': 'e: recorded by gateEnv for audit.',
    'check-lock-ranges.ts:BUN_OPTIONS': 'b: effective Bun settings are audited.',
    'check_lib.ts:<computed>': 'e: reads quality settings whose QG_ keys the runner strips.',
    'check_file_length.ts:<computed>': 'd: rejects invoker exemptions without a harness sentinel.',
    'extract-dry-run.ts:PWD': 'b: shell working-directory bookkeeping.',
    'test-coverage.ts:GITHUB_ACTIONS': 'b: selects post-pass report summary hint only.',
    'test-coverage.ts:PWD': 'a: set to the coverage runner root.',
    'check-deps-guard.ts:GITHUB_TOKEN': 'e: reads it only in the standalone --repo/--pr mode.',
    'promote-deploy.ts:GITHUB_OUTPUT': 'e: --check returns before writing workflow outputs.',
    'promote-deploy.ts:GITHUB_EVENT_NAME': 'e: --check returns before the recovery input.',
    'promote-deploy.ts:GITHUB_REPOSITORY': 'c: validates owner/repo for promotion only.',
    'promote-deploy.ts:PAST_UNSERVED_SHA': 'e: --check returns before the recovery input.',
    'promote-deploy.ts:SOURCE_BRANCH': 'e: recipe sets main or staging.',
    'release-prepare.ts:GITHUB_OUTPUT': 'e: --check-changelog returns before workflow writes.',
    'release-prepare.ts:GITHUB_REPOSITORY': 'c: validates owner/repo for release only.',
    'release-prepare.ts:GH_TOKEN': 'e: --check-changelog returns before authentication.',
    'release-prepare.ts:RELEASE_WRITE_TOKEN': 'e: --check-changelog returns before writes.',
    'release-prepare.ts:RELEASE_BOT_USER_ID': 'e: --check-changelog returns before App reads.',
    'release-prepare.ts:KIT_RELEASE_TEST_POLL_MS': 'e: --check-changelog returns before polling.',
    'test-coverage.ts:COVERAGE_BLOB': 'e: admission rejects it; set for coverage parts.',
    'test-coverage.ts:COVERAGE_CHANGED_BASE': 'e: rejected by full gate admission.',
    'test-coverage.ts:COVERAGE_LIST_KIT': 'e: rejected by full gate admission.',
    'test-coverage.ts:COVERAGE_LIST_ONLY': 'e: admission rejects it; set for inventory.',
    'test-coverage.ts:COVERAGE_LIST_PARTS': 'e: admission rejects it; set for preflight.',
    'test-coverage.ts:COVERAGE_ONLY': 'e: admission binds it to the shard.',
    'test-coverage.ts:COVERAGE_PART': 'e: admission rejects it; set for coverage parts.',
  }
  reviewScannerEnv(
    allowed,
    [...scannerSourcePaths()].flatMap((path) =>
      inheritedEnvReads(path).map((name) => [path, name] as const),
    ),
  )
}

function reviewScannerEnv(
  allowed: Record<string, AllowedReason>,
  reads: Iterable<readonly [path: string, name: string]>,
) {
  // In CI mode, so the local-only removal of GITHUB_REPOSITORY does not count as a strip rule.
  const stripped = (name: string) =>
    !Object.hasOwn(gateEnv({ GITHUB_ACTIONS: 'true', [name]: 'inherited' }), name)
  const missing = new Set<string>()
  const unused = new Set(Object.keys(allowed))
  for (const [path, name] of reads) {
    const entry = `${path}:${name}`
    if (portedScannerSources.includes(path) && name === '<computed>') missing.add(entry)
    else if (Object.hasOwn(allowed, entry)) unused.delete(entry)
    else if (portedScannerSources.includes(path) || !stripped(name)) missing.add(entry)
  }
  assert.deepEqual([...missing].sort(), [], 'Review new scanner environment reads')
  assert.deepEqual([...unused].sort(), [], 'Remove obsolete scanner environment exceptions')
}

function policyGuardRecognizesAliasesAndLookups() {
  const manifest = {
    'validate:full': `${rootGateLaunch} first`,
    'validate:tooling': `${rootGateLaunch} tooling`,
    tooling: 'bun run tooling-leaf',
    'tooling-leaf': 'bash scripts/kit/test-tooling-only.sh',
    first: "bun --no-env-file run 'second'",
    second: 'bun run leaf && bun run first',
    leaf: 'bash scripts/kit/test-leaf.sh',
  }
  assert.deepEqual(
    [...gateCommands(manifest)],
    [manifest.first, manifest.tooling, manifest.second, manifest['tooling-leaf'], manifest.leaf],
  )
  assert.deepEqual(
    [...scriptEnvReads("process.env[name]; Bun.env['EXTRA_MODE']; process['env']?.[name]")],
    ['<computed>', 'EXTRA_MODE', '<computed>'],
  )
  assert.deepEqual(
    portEnvReads(`
      checkedEnvPath( /* comment */ "PWD")
      validEnvPath('GITHUB_REPOSITORY', repo)
      Bun.env['TMPDIR']
      import.meta.env[\`MODE\`]
      const metadata = { process: false, Bun: true }
      metadata.process
      globalThis['node:process']
      import('node:path')
    `),
    ['PWD', 'GITHUB_REPOSITORY', 'TMPDIR', 'MODE'],
  )
  const scanner = 'check-banned-strings.ts'
  for (const source of [
    "import 'node:process'",
    "import { env as vars } from 'process'; vars[key]",
    'import("node:process")',
    'import(`process`)',
    "require('node:process')",
    'require(`process`)',
    "export { env } from 'process'",
    "export * from 'node:process'",
    "import runtime = require('process')",
    "type Vars = import('node:process').ProcessEnv",
    'globalThis.process.env[key]',
    "globalThis?.['process']",
    'global.process',
    'global[`process`].env[key]',
    'process.env[key]',
    'checkedEnvPath(key)',
    "process['env'].PATH",
    'process[key]',
    "process['argv']",
    "send(process['env'])",
    'send(process.env)',
    "const { 'env': vars } = process; vars[key]",
    'const { env } = process; env[key]',
    'const { PATH } = process.env',
    'const { ...vars } = process; vars.env[key]',
    'const vars = process.env; vars[key]',
    "const vars = Bun.env; vars['PATH']",
    'const { PATH } = import.meta.env',
    'const vars = import.meta.env; vars[key]',
    'Bun["env"]?.[key]',
    'import.meta.env[key]',
    'process.env.PATH = value',
    'delete process.env.PATH',
    'delete process.env?.PATH',
    '({ PATH: process.env.PATH } = values)',
  ]) {
    const reads = portEnvReads(source, scanner)
    assert.deepEqual(reads, ['<computed>'], source)
    assert.throws(
      () =>
        reviewScannerEnv(
          { [`${scanner}:<computed>`]: 'e: intentionally present in regression fixture.' },
          reads.map((name) => [scanner, name] as const),
        ),
      { message: /^Review new scanner environment reads/ },
      source,
    )
  }
  assert.deepEqual(
    portEnvReads('Object.assign(process.env, { ROOT: root })', 'check-zero-edit-zones.ts'),
    ['<computed>'],
  )
  assert.deepEqual(
    portEnvReads(
      'export function assertGitEnv() { return Object.entries(process.env) }',
      'lib/physical-path.ts',
    ),
    ['<computed>'],
  )
  assert.deepEqual(
    [...shellEnvReads(`LOCAL_MODE=fixed\necho "$LOCAL_MODE" "\${INHERITED_MODE:-x}" "\${!name}"`)],
    ['INHERITED_MODE', '<computed>'],
  )
}

const scannerFiles = [
  'check-debt.ts',
  'lib/debt-comments.ts',
  'check-zero-edit-zones.ts',
  'lib/kit-only.ts',
  'lib/kit-only-check.ts',
  'check-bun-version.ts',
  'check-actions-pin.ts',
  'lib/workflow-sources.ts',
  'lib/gate-issues.ts',
  'check-typescript-major.ts',
  'check-import-boundaries.ts',
  'check-wrangler-migrations-dir.ts',
  'lib/wrangler-d1.ts',
  'lib/migration-order.ts',
  'check-doc-hygiene.ts',
  'kit-only.ts',
  'check-adr-frontmatter.ts',
  'check-qualified-refs.ts',
  'lib/bare-issue-ref.ts',
  'check-stack-contract.ts',
  'check-banned-strings.ts',
  'extract-dry-run.ts',
  'lib/extract-process.ts',
  'lib/physical-path.ts',
  'check-migrations-contract.ts',
  'check-migration-prefixes.ts',
  'lib/kit-schema-input.ts',
  'lib/kit-schema-payload.ts',
  'check-tsconfig-orphans.ts',
  'lib/bun-check-flags.ts',
  'lib/tsconfig-compiler-records.ts',
  'lib/tsconfig-orphan-inventory.ts',
  'check-lock-ranges.ts',
  'lib/omitted-lock-rows.ts',
  'lib/materialize-tree.ts',
  'lib/stack-bun-keys.ts',
  'lib/stack-doc-status.ts',
  'check_file_length.ts',
  'check_folder_size.ts',
  'check_lib.ts',
  'product_exempt.ts',
]

function writeManifest(fixture: string, fixtureScripts: Record<string, string>) {
  writeFileSync(
    join(fixture, 'package.json'),
    JSON.stringify({
      packageManager,
      private: true,
      trustedDependencies: [],
      scripts: fixtureScripts,
    }),
  )
}

function writeTaskRecipe(fixture: string, task: string) {
  const tooling = scripts['validate:tooling']
  // The task and the scripts it runs through `bun run`.
  const commands = new Set(taskCommands([task], scripts))
  writeManifest(fixture, {
    'validate:full': `${rootGateLaunch} ${task} test:coverage`,
    'validate:tooling': tooling,
    ...Object.fromEntries(recipeTasks(tooling).map((name) => [name, 'true'])),
    ...Object.fromEntries(Object.entries(scripts).filter(([, command]) => commands.has(command))),
    'test:coverage': scripts['test:coverage'],
  })
}

function writeAdditionalProbes(fixture: string) {
  mkdirSync(join(fixture, 'config/product'))
  writeFileSync(
    join(fixture, 'config/product/inheritance.json'),
    JSON.stringify({ upstreamCommit: 'invalid' }),
  )
  mkdirSync(join(fixture, '.dev'))
  writeFileSync(join(fixture, '.dev/stack.yml'), 'bun_version: 1.4.5\n')
  mkdirSync(join(fixture, '.github/workflows'), { recursive: true })
  writeFileSync(
    join(fixture, '.github/workflows/probe.yml'),
    'jobs:\n  probe:\n    steps:\n      - uses: actions/checkout@v4\n',
  )
}

async function documentationScannerParity(fixture: string, env: NodeJS.ProcessEnv, empty: string) {
  // The ADR and bare-reference checks run in the Kit only (ADR-0034 D3).
  const marker = join(fixture, 'config/product/inheritance.json')
  renameSync(marker, `${marker}.off`)
  fixtureGit(fixture, 'remote', 'set-url', 'origin', 'https://github.com/go-silex/unkillable-kit')
  const docs = join(fixture, 'docs/kit')
  const adr = join(docs, 'architecture/adr/0001-probe.md')
  const index = join(docs, 'architecture/index.md')
  mkdirSync(dirname(adr), { recursive: true })
  writeFileSync(
    join(fixture, '.dev/stack.yml'),
    'schema_version: "1.0"\ndocs:\n  path: docs/kit\nstandards:\n  agent_entry: AGENTS.md\n',
  )
  writeFileSync(join(fixture, 'AGENTS.md'), '# Agents\n')
  writeFileSync(join(fixture, 'README.md'), '# Fixture\n')
  writeFileSync(
    join(docs, 'README.md'),
    '# Kit\n\n[Decisions](architecture/index.md)\n[Probe](architecture/adr/0001-probe.md)\n',
  )
  writeFileSync(
    index,
    '# Decisions\n\n<!-- ADR-INDEX:START -->\n[Probe](adr/0001-probe.md)\n<!-- ADR-INDEX:END -->\n',
  )
  writeFileSync(adr, '# Malformed ADR with no frontmatter\n')
  await scannerParity(fixture, env, 'doc:check', /0001-probe\.md: missing frontmatter/, [
    { ADR_FRONTMATTER_ROOT: empty },
  ])
  writeFileSync(
    adr,
    '---\ntitle: Probe\nstatus: accepted\nnormative: true\naxial: true\nsummary: Probe\n---\n\n# Probe\n',
  )
  const generate = spawnSync(
    process.execPath,
    [...gateFlags, 'run', 'scripts/kit/check-adr-frontmatter.ts', '--write'],
    { cwd: fixture, env, encoding: 'utf8' },
  )
  assert.equal(generate.status, 0, generate.stderr)
  writeFileSync(join(fixture, 'packages/ref-probe.ts'), '// See issue \u002342.\n')
  await scannerParity(fixture, env, 'doc:check', /packages\/ref-probe\.ts:1:/, [
    { QUALIFIED_REFS_ROOT: empty },
  ])
  fixtureGit(fixture, 'remote', 'set-url', 'origin', 'https://github.com/fixture/product.git')
  renameSync(`${marker}.off`, marker)
}

function writeRunnerFixture(fixture: string) {
  const fixtureScripts = join(fixture, 'scripts/kit')
  mkdirSync(join(fixtureScripts, 'lib'), { recursive: true })
  mkdirSync(join(fixture, 'config/kit'), { recursive: true })
  for (const name of readdirSync(kitScripts)) {
    if (/^root-gate(?:-.*)?\.ts$/.test(name) && !name.endsWith('.test.ts')) {
      copyFileSync(join(kitScripts, name), join(fixtureScripts, name))
    }
  }
  for (const name of [
    'check-lock-provenance.ts',
    'check-release-age-excludes.ts',
    'lib/jsonc-strict.ts',
    'lib/kit-apps.ts',
    'lib/root-gate-receipt.ts',
    'lib/tooling-shards.ts',
    'lib/workflow-log.ts',
    'lib/checkout-ls-files.ts',
    'lib/checkout-integrity.ts',
    'resolve-tree-identity.ts',
  ]) {
    copyFileSync(join(kitScripts, name), join(fixtureScripts, name))
  }
  cpSync(join(kitScripts, 'lock-provenance'), join(fixtureScripts, 'lock-provenance'), {
    recursive: true,
  })
  // A literal checkout path lets the tooling selector map this suite to `config/kit` only.
  const kitConfig = join(kitRoot, 'config/kit')
  for (const name of ['bunfig.gates.toml', 'lock-policy.json', 'zero-edit-zones.json']) {
    copyFileSync(join(kitConfig, name), join(fixture, 'config/kit', name))
  }
  for (const app of readKitRoster(fixture).apps) {
    mkdirSync(join(fixture, 'apps', app), { recursive: true })
    writeFileSync(join(fixture, 'apps', app, 'package.json'), '{}\n')
  }
  // The recipe requires a coverage task. Only its partition-list preflight should run here.
  writeFileSync(
    join(fixtureScripts, 'test-coverage.ts'),
    "if (process.env.COVERAGE_LIST_PARTS !== '1') process.exit(97)\n",
  )
  writeFileSync(
    join(fixture, 'bun.lock'),
    JSON.stringify({ lockfileVersion: 1, workspaces: { '': {} }, packages: {} }),
  )
  mkdirSync(join(fixture, 'empty'))
}

function fixtureEnv(fixture: string) {
  return { PATH: process.env.PATH, HOME: fixture }
}

// Git hooks export GIT_DIR: inheriting it could write into the invoking repository.
function fixtureGit(fixture: string, ...args: string[]) {
  const git = spawnSync('git', args, {
    cwd: fixture,
    env: fixtureEnv(fixture),
    encoding: 'utf8',
  })
  assert.equal(git.status, 0, git.stderr)
}

function writeScannerFixture(fixture: string) {
  writeRunnerFixture(fixture)
  for (const name of scannerFiles) {
    copyFileSync(join(kitScripts, name), join(fixture, 'scripts/kit', name))
  }
  mkdirSync(join(fixture, 'packages'))
  writeFileSync(
    join(fixture, 'packages/probe.ts'),
    '// biome-ignore lint/suspicious/noExplicitAny: probe\nexport const gateProbe: any = 1\n',
  )
  writeFileSync(join(fixture, 'packages/wrangler.toml'), 'name = "probe"\n')
  writeAdditionalProbes(fixture)
  fixtureGit(fixture, 'init', '-q')
}

async function runTask(fixture: string, env: NodeJS.ProcessEnv, recipe = 'validate:full') {
  const child = Bun.spawn([process.execPath, 'run', recipe], {
    cwd: fixture,
    env,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, status] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return {
    status,
    stdout: stdout.replace(/"durationMs":\d+(?:\.\d+)?/g, '"durationMs":0'),
    stderr,
  }
}

async function scannerParity(
  fixture: string,
  env: NodeJS.ProcessEnv,
  task: string,
  expected: RegExp,
  overrides: NodeJS.ProcessEnv[],
) {
  writeTaskRecipe(fixture, task)
  const baseline = await runTask(fixture, env)
  const output = baseline.stdout + baseline.stderr
  assert.equal(baseline.status, 1, output)
  assert.match(output, expected)
  for (const change of overrides) {
    assert.deepEqual(
      await runTask(fixture, { ...env, ...change }),
      baseline,
      `${task} must ignore ${Object.keys(change).join(', ')}`,
    )
  }
}

async function zeroEditIdentityParity(fixture: string, env: NodeJS.ProcessEnv) {
  fixtureGit(fixture, 'remote', 'add', 'origin', 'https://github.com/fixture/product.git')
  const kitIdentity = { GITHUB_REPOSITORY: 'go-silex/unkillable-kit' }
  const mismatch = /inheritance marker present on kit-allowlisted origin/
  const product = /upstreamCommit must be a full 40-char SHA/
  const direct = (overrides: NodeJS.ProcessEnv) =>
    spawnSync(
      process.execPath,
      [...gateFlags, '--no-install', 'scripts/kit/check-zero-edit-zones.ts'],
      { cwd: fixture, env: { ...env, ...overrides }, encoding: 'utf8' },
    )
  const directProduct = direct({})
  assert.equal(directProduct.status, 1, directProduct.stderr)
  assert.match(directProduct.stderr, product)
  const directKit = direct(kitIdentity)
  assert.equal(directKit.status, 1, directKit.stderr)
  assert.match(directKit.stderr, mismatch)

  writeTaskRecipe(fixture, 'zero-edit')
  const local = await runTask(fixture, { ...env, ...kitIdentity })
  assert.equal(local.status, 1, local.stdout)
  assert.match(local.stdout + local.stderr, product)
  const ci = await runTask(fixture, { ...env, ...kitIdentity, GITHUB_ACTIONS: 'true' })
  assert.equal(ci.status, 1, ci.stdout)
  assert.match(ci.stdout + ci.stderr, mismatch)
}

async function workspaceScannerParity(fixture: string, env: NodeJS.ProcessEnv, empty: string) {
  writeFileSync(join(fixture, 'packages/ban-probe.ts'), '// shlink\n')
  const rgConfig = join(fixture, 'rg-probe.conf')
  writeFileSync(rgConfig, '--glob=!*.ts\n')
  await scannerParity(fixture, env, 'banlist', /BANLIST HIT: pattern \/shlink\//, [
    { ZERO_EDIT_ROOT: empty },
    { RIPGREP_CONFIG_PATH: rgConfig },
  ])
  await scannerParity(fixture, env, 'extract-dry-run', /MISSING: turbo\.jsonc/, [
    { EXTRACT_ROOT: empty },
    { EXTRACT_MODE: 'kit', EXTRACT_HARNESS_SENTINEL: empty },
  ])
  writeFileSync(
    join(fixture, 'config/product/migrations-contract-grandfathered.txt'),
    'invalid pin\n',
  )
  await scannerParity(fixture, env, 'migrations-contract:check', /grandfathered\.txt:1: expected/, [
    { MIGRATIONS_CONTRACT_ROOT: empty },
  ])
  mkdirSync(join(fixture, 'node_modules/.bin'))
  symlinkSync(join(kitRoot, 'node_modules/.bin/tsc'), join(fixture, 'node_modules/.bin/tsc'))
  symlinkSync(join(kitRoot, 'node_modules/typescript'), join(fixture, 'node_modules/typescript'))
  writeFileSync(
    join(fixture, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { noLib: true }, files: ['apps/example-api/probe.ts'] }),
  )
  fixtureGit(fixture, 'add', 'bun.lock', 'packages/probe.ts')
  fixtureGit(
    fixture,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '-qm',
    'Add scanner inputs',
  )
  await scannerParity(fixture, env, 'tsconfig-orphans:check', /ORPHAN packages\/probe\.ts/, [
    { TSCONFIG_ORPHANS_ROOT: empty },
  ])
  await scannerParity(fixture, env, 'lock-ranges:check', /no range checked/, [
    { LOCK_RANGES_ROOT: empty },
  ])
}

async function missingParsersStayOffline(fixture: string, env: NodeJS.ProcessEnv) {
  const requests: string[] = []
  const registry = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      requests.push(new URL(request.url).pathname)
      return new Response(null, { status: 404 })
    },
  })
  try {
    const endpoint = registry.url.href
    for (const [task, parser] of [
      ['bun-version:check', 'yaml'],
      ['actions-pin:check', 'yaml'],
      ['import-boundary', 'oxc-parser'],
    ] as const) {
      writeTaskRecipe(fixture, task)
      const result = await runTask(
        fixture,
        { ...env, BUN_CONFIG_REGISTRY: endpoint, HTTP_PROXY: endpoint, HTTPS_PROXY: endpoint },
        task,
      )
      assert.deepEqual(requests, [], `${task} attempted to install a missing parser`)
      assert.notEqual(result.status, 0)
      assert.ok(result.stderr.includes(parser), result.stderr)
    }
  } finally {
    registry.stop(true)
  }
}

async function scannerOverridesDoNotReachTasks() {
  const fixture = mkdtempSync(join(tmpdir(), 'kit-root-gate-env-'))
  try {
    writeScannerFixture(fixture)
    const empty = join(fixture, 'empty')
    const env = fixtureEnv(fixture)
    await scannerParity(fixture, env, 'zero-edit', /upstreamCommit must be a full 40-char SHA/, [
      { ZERO_EDIT_ROOT: empty },
      { ZERO_EDIT_MODE: 'kit', ZERO_EDIT_HARNESS_SENTINEL: empty },
    ])
    await zeroEditIdentityParity(fixture, env)
    await missingParsersStayOffline(fixture, env)
    // Run the same scanners with their dependencies installed.
    mkdirSync(join(fixture, 'node_modules'))
    const local = createRequire(join(kitRoot, 'package.json'))
    for (const name of ['oxc-parser', 'yaml']) {
      const dir = dirname(local.resolve(`${name}/package.json`))
      symlinkSync(dir, join(fixture, 'node_modules', name), 'dir')
    }
    await scannerParity(fixture, env, 'debt:check', /FAIL: 1 untagged suppression/, [
      { DEBT_ROOT: empty },
      { DEBT_UNTAGGED_MODE: 'warn' },
    ])
    await scannerParity(fixture, env, 'bun-version:check', /bun_version is forbidden/, [
      { BUN_VERSION_ROOT: empty },
    ])
    await scannerParity(fixture, env, 'actions-pin:check', /unpinned ref `v4`/, [
      { ACTIONS_PIN_ROOT: empty },
    ])
    await scannerParity(fixture, env, 'ts-major', /package.json has no typescript pin/, [
      { TS_MAJOR_ROOT: empty },
    ])
    await scannerParity(
      fixture,
      env,
      'wrangler-migrations:check',
      /wrangler config lives under packages/,
      [{ WRANGLER_MIG_ROOT: empty }],
    )
    await scannerParity(fixture, env, 'doc:check', /check-doc-hygiene: FAIL/, [
      { DOC_HYGIENE_ROOT: empty },
    ])
    const packages = join(fixture, 'packages')
    const hiddenPackages = join(fixture, 'hidden-packages')
    renameSync(packages, hiddenPackages)
    await scannerParity(
      fixture,
      env,
      'quality-gates:check',
      /check_file_length: expected directory/,
      [{ QG_FILE_LENGTH_DISABLE: '1' }],
    )
    renameSync(hiddenPackages, packages)
    mkdirSync(join(fixture, 'apps/example-api'), { recursive: true })
    writeFileSync(join(fixture, 'apps/example-api/probe.ts'), 'export const api = 1\n')
    writeFileSync(
      join(fixture, 'packages/import-probe.ts'),
      "import { api } from '../apps/example-api/probe'\nexport { api }\n",
    )
    await scannerParity(fixture, env, 'import-boundary', /import-boundary: 2 violation/, [
      { IMPORT_BOUNDARY_ROOT: empty },
    ])
    writeFileSync(join(fixture, '.github/workflows/ci.yml'), 'jobs: {}\n')
    await scannerParity(
      fixture,
      env,
      'stack-contract:check',
      /inheritance upstreamCommit must be a full SHA/,
      [{ STACK_CONTRACT_ROOT: empty }],
    )
    await documentationScannerParity(fixture, env, empty)
    for (let i = 0; i < 41; i++) {
      writeFileSync(join(fixture, 'apps/example-api', `file-${i}.ts`), '')
    }
    await scannerParity(fixture, env, 'quality-gates:check', /files \(max 40\)/, [
      { QG_FOLDER_SIZE_DISABLE: '1' },
    ])
    await workspaceScannerParity(fixture, env, empty)
  } finally {
    rmSync(fixture, { recursive: true, force: true })
  }
}

function overridesFor(empty: string): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(
      [...scannerRoots, ...settingOverrides, ...qualityOverrides, ...gitOverrides].map((name) => [
        name,
        empty,
      ]),
    ),
    // The scanner now passes --no-config, so its behavior cannot prove child env scrubbing.
    RIPGREP_CONFIG_PATH: empty,
    DEBT_UNTAGGED_MODE: 'warn',
    DEBT_EXPIRY_MODE: 'off',
    EXTRACT_MODE: 'kit',
    ZERO_EDIT_MODE: 'kit',
    QG_FILE_LENGTH_DISABLE: '1',
    QG_FOLDER_SIZE_DISABLE: '1',
    QG_FILE_MODE: 'staged',
  }
}

async function captureTaskEnvs(fixture: string, recipe: string, env: NodeJS.ProcessEnv) {
  const result = await runTask(fixture, env, recipe)
  assert.equal(result.status, 0, result.stderr || result.stdout)
  const dir = join(fixture, 'task-envs')
  const entries = readdirSync(dir)
    .sort()
    .map(
      (task) =>
        [task, JSON.parse(readFileSync(join(dir, task), 'utf8')) as NodeJS.ProcessEnv] as const,
    )
  for (const [task] of entries) rmSync(join(dir, task))
  return Object.fromEntries(entries)
}

async function everyGateTaskReceivesTheSameEnv() {
  const fixture = mkdtempSync(join(tmpdir(), 'kit-root-gate-all-envs-'))
  try {
    writeRunnerFixture(fixture)
    mkdirSync(join(fixture, 'task-envs'))
    // One file per canonical task keeps parallel tooling invocations independent.
    writeFileSync(
      join(fixture, 'probe.ts'),
      `
      import { writeFileSync } from 'node:fs'
      const task = process.argv[2]
      writeFileSync('task-envs/' + task, JSON.stringify(process.env), { flag: 'wx' })
    `,
    )
    const recipes = gateRecipes(scripts)
    const tasks = Object.values(recipes).flatMap(recipeTasks)
    writeManifest(fixture, {
      ...recipes,
      ...Object.fromEntries(
        tasks.map((task) => [task, `bun ${gateFlags.join(' ')} --no-install run probe.ts ${task}`]),
      ),
    })
    const env = { ...fixtureEnv(fixture), BUN_OPTIONS: '--no-env-file' }
    const overrides = { ...overridesFor(join(fixture, 'empty')), GITHUB_REPOSITORY: 'stale/kit' }
    for (const [name, recipe] of Object.entries(recipes)) {
      const expected = recipeTasks(recipe)
      const baseline = await captureTaskEnvs(fixture, name, env)
      assert.deepEqual(Object.keys(baseline), expected.sort(), `${name} task inventory`)
      const actual = await captureTaskEnvs(fixture, name, { ...env, ...overrides })
      for (const [task, seen] of Object.entries(actual)) {
        const leaked = Object.keys(overrides).filter((key) => Object.hasOwn(seen, key))
        assert.deepEqual(leaked, [], `${name} / ${task} inherited stripped environment`)
      }
      // Same fixture, command and task names: no runner-varying env keys need to be excluded.
      assert.deepEqual(actual, baseline, `${name} task environments`)
      const ci = await captureTaskEnvs(fixture, name, {
        ...env,
        GITHUB_ACTIONS: 'true',
        GITHUB_REPOSITORY: 'actions/fixture',
      })
      for (const [task, seen] of Object.entries(ci)) {
        assert.equal(seen.GITHUB_REPOSITORY, 'actions/fixture', `${name} / ${task} CI identity`)
      }
    }
  } finally {
    rmSync(fixture, { recursive: true, force: true })
  }
}

function taskEnvScrubsRootAndPolicyOverrides() {
  const hookEnv = {
    GITHUB_ACTIONS: 'true',
    GITHUB_REPOSITORY: 'actions/fixture',
    GIT_INDEX_FILE: '/checkout/index',
    GIT_CONFIG_GLOBAL: '/dev/null',
  }
  const taskEnv = gateEnv({
    ...overridesFor('/empty'),
    ...hookEnv,
    BUN_OPTIONS: '--silent',
    PATH: '/tools',
  })
  assert.deepEqual(taskEnv, {
    ...hookEnv,
    PATH: '/tools',
    BUN_OPTIONS: '--silent --no-env-file',
    ROOT_GATE_INVOKER_BUN_OPTIONS: '--silent',
  })
}

{
  const settled = await Promise.allSettled([
    everyGateTaskReceivesTheSameEnv(),
    scannerOverridesDoNotReachTasks(),
  ])
  const failure = settled.find(
    (result): result is PromiseRejectedResult => result.status === 'rejected',
  )
  if (failure) throw failure.reason
}
taskEnvScrubsRootAndPolicyOverrides()
scannerPolicyIsReviewed()
policyGuardRecognizesAliasesAndLookups()
console.log('PASS Root gate scanner environment and policy inventory')
