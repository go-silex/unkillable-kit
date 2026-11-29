import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import {
  gateEnv,
  isRootEnvName,
  recipeTasks,
  rootGateLaunch,
  scannerEnvOverrides,
} from './root-gate-recipe'

const kitScripts = import.meta.dirname
const kitRoot = join(kitScripts, '../..')
const { scripts }: { scripts: Record<string, string> } = JSON.parse(
  readFileSync(join(kitRoot, 'package.json'), 'utf8'),
)

const scannerRoots = [
  'ACTIONS_PIN_ROOT',
  'ADR_FRONTMATTER_ROOT',
  'BAR_SSOT_ROOT',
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
  const fullCommands = [...taskCommands(recipeTasks(scripts['validate:full']), scripts)].join('\n')
  const paths = new Set(
    [...fullCommands.matchAll(/\bscripts\/kit\/([\w./-]+\.(?:sh|[cm]?[jt]sx?))\b/g)].map(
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
  yield* paths
}

function* scriptEnvReads(source: string) {
  const properties =
    /\b(?:process|Bun)(?:\s*\.\s*env\b|\s*\[\s*['"]env['"]\s*\])\s*(?:\??\.\s*(\w+)|(?:\?\.\s*)?\[\s*([^\]]+?)\s*\])/g
  for (const [, dot, bracket] of source.matchAll(properties)) {
    yield dot ?? bracket.match(/^(['"`])(\w+)\1$/)?.[2] ?? '<computed>'
  }
  const destructuring = /\{([^{}]*)\}\s*=\s*(?:process|Bun)\s*\.\s*env\b/g
  const key = /(?:^|,)\s*(?:['"]?(\w+)['"]?|(\[[^\]]+\]))\s*(?=[:,=]|$)/g
  for (const [, properties] of source.matchAll(destructuring)) {
    for (const [, name] of properties.matchAll(key)) yield name ?? '<computed>'
  }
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

function scannerPolicyIsReviewed() {
  const stripped = new Set<string>(scannerEnvOverrides)
  const allowed: Record<string, string> = {
    'check-zero-edit-zones.sh:CHECKER_DIR': 'Scanner assigns its own script directory.',
    'check-zero-edit-zones.sh:ZONES_FILE': 'Resolved from the scanner zones option.',
    'check-zero-edit-zones.sh:ZERO_EDIT_DEPENDABOT_PREFLIGHT': 'Set from the scanner argument.',
    'check-zero-edit-zones.sh:ZERO_EDIT_BASE_REF': 'Any nonempty inherited value fails closed.',
    'check-zero-edit-zones.sh:GITHUB_REPOSITORY': 'CI identity paired with the marker.',
    'resolve-tree-identity.ts:GITHUB_REPOSITORY': 'CI identity paired with the marker.',
    'extract-compose-proof.ts:KIT_MIG_DIR': 'Set for the proof child from the tree root.',
    'check-migrations-contract.ts:GIT_GRAFT_FILE': 'Disables the shallow-history waiver.',
    'check-lock-ranges.ts:ROOT_GATE_INVOKER_BUN_OPTIONS': 'Bun settings under audit.',
    'check-lock-ranges.ts:BUN_OPTIONS': 'Direct invocations audit their effective Bun settings.',
    'check-lock-ranges.ts:PATH': 'Locates Git and Bun, not scanner policy.',
    'check_lib.sh:<computed>': 'Reads the documented quality gate opt-outs named by its callers.',
    'check-agents-adr-hygiene.sh:AGENTS_ADR_MODE': 'Documented strict opt-in.',
    'check-bar-ssot.sh:RUNNER_TEMP': 'Literal CI receipt path inspected in workflow commands.',
    'check-bar-ssot.sh:PRODUCERS_RESULT': 'Literal argument inspected in workflow commands.',
    'check-typescript-major.sh:BUN': 'The scanner assigns it from `type -P bun` before use.',
    'check-deps-guard.ts:GITHUB_TOKEN': 'Authentication for the standalone dependency report.',
    'extract-dry-run.sh:KIT_APP_ALLOW': 'The scanner populates this array from Kit zones.',
    'check_lib.sh:EXEMPT_FILE': 'Set by the calling quality checker.',
    'check_lib.sh:QG_EXEMPT_UNIT': 'Set by the calling quality checker.',
    'test-zod-entry-init.sh:ZOD_ENTRY_BUNDLE': 'Explicitly set for the probe child.',
    'test-zod-entry-init.sh:JSON': 'Inline probe JSON object, not a shell variable.',
    'test-zod-entry-init.sh:TMPDIR': 'Places the probe in the caller’s temporary directory.',
    'promote-deploy.ts:GITHUB_OUTPUT': 'Destination for workflow step outputs.',
    'promote-deploy.ts:GITHUB_REPOSITORY': 'GitHub-supplied repository identity.',
    'promote-deploy.ts:SOURCE_BRANCH': 'Set to main or staging by the gate launch.',
    'release-prepare.ts:GITHUB_OUTPUT': 'Destination for workflow step outputs.',
    'release-prepare.ts:GITHUB_REPOSITORY': 'Release workflow identity, not changelog validation.',
    'release-prepare.ts:GH_TOKEN': 'Release authentication, not changelog validation.',
    'release-prepare.ts:RELEASE_WRITE_TOKEN': 'Release authentication, not changelog validation.',
    'release-prepare.ts:RELEASE_BOT_USER_ID': 'Release App identity, not changelog validation.',
    'release-prepare.ts:KIT_RELEASE_TEST_POLL_MS': 'Release polling, not changelog validation.',
    'check_file_length.sh:QG_FILE_LENGTH_DISABLE': 'Documented repository opt-out.',
    'check_folder_size.sh:QG_FOLDER_SIZE_DISABLE': 'Documented repository opt-out.',
    'check_file_length.sh:QG_FILE_MODE': 'The quality gate command sets tree mode.',
    'check_file_length.sh:QG_FILE_MAX': 'The quality gate command unsets it.',
    'check_file_length.sh:QG_FILE_ROOTS': 'The quality gate command unsets it.',
    'check_file_length.sh:QG_FILE_EXEMPTIONS': 'The quality gate command unsets it.',
    'check_file_length.sh:QG_FILE_PRODUCT_EXEMPTIONS': 'The quality gate command unsets it.',
    'check_folder_size.sh:QG_FOLDER_MAX': 'The quality gate command unsets it.',
    'check_folder_size.sh:QG_FOLDER_ROOTS': 'The quality gate command unsets it.',
    'check_folder_size.sh:QG_FOLDER_EXEMPTIONS': 'The quality gate command unsets it.',
    'check_folder_size.sh:QG_FOLDER_PRODUCT_EXEMPTIONS': 'The quality gate command unsets it.',
    'test-coverage.sh:COVERAGE_BLOB': 'Validated by coverage admission; set for coverage parts.',
    'test-coverage.sh:COVERAGE_CHANGED_BASE': 'Rejected when the full gate executes.',
    'test-coverage.sh:COVERAGE_LIST_KIT': 'Validated by coverage admission.',
    'test-coverage.sh:COVERAGE_LIST_ONLY': 'Validated by coverage admission.',
    'test-coverage.sh:COVERAGE_LIST_PARTS': 'Validated by coverage admission; set for preflight.',
    'test-coverage.sh:COVERAGE_ONLY': 'Validated by coverage admission; set for coverage shards.',
    'test-coverage.sh:COVERAGE_PART': 'Validated by coverage admission; set for coverage parts.',
  }
  // Bash supplies these; they are not scanner inputs.
  const shellRuntime = ['BASH_REMATCH', 'BASH_SOURCE', 'PWD']
  const missing = new Set<string>()
  for (const path of scannerSourcePaths()) {
    const source = readFileSync(join(kitScripts, path), 'utf8')
    const reads = [
      ...scriptEnvReads(source),
      ...(path.endsWith('.sh') ? shellEnvReads(source) : []),
    ]
    for (const name of reads) {
      const entry = `${path}:${name}`
      if (isRootEnvName(name) || stripped.has(name) || Object.hasOwn(allowed, entry)) continue
      if (path.endsWith('.sh') && shellRuntime.includes(name)) continue
      missing.add(entry)
    }
  }
  assert.deepEqual([...missing].sort(), [], 'Review new scanner environment reads')
}

function policyGuardRecognizesAliasesAndLookups() {
  const manifest = {
    first: "bun --no-env-file run 'second'",
    second: 'bun run leaf && bun run first',
    leaf: 'bash scripts/kit/test-leaf.sh',
  }
  assert.deepEqual([...taskCommands(['first'], manifest)], Object.values(manifest))
  assert.deepEqual(
    [...scriptEnvReads("process.env[name]; Bun.env['EXTRA_MODE']; process['env']?.[name]")],
    ['<computed>', 'EXTRA_MODE', '<computed>'],
  )
  assert.deepEqual(
    [...shellEnvReads(`LOCAL_MODE=fixed\necho "$LOCAL_MODE" "\${INHERITED_MODE:-x}" "\${!name}"`)],
    ['INHERITED_MODE', '<computed>'],
  )
}

const fastTasks: Record<string, string> = {
  'debt:check': 'check-debt.ts',
  'zero-edit': 'check-zero-edit-zones.sh',
  'bun-version:check': 'check-bun-version.ts',
  'actions-pin:check': 'check-actions-pin.ts',
}

function writeTaskRecipe(fixture: string, task: string) {
  writeFileSync(
    join(fixture, 'package.json'),
    JSON.stringify({
      packageManager: 'bun@1.4.5',
      private: true,
      trustedDependencies: [],
      scripts: {
        'validate:full': `${rootGateLaunch} ${task} test:coverage`,
        [task]: scripts[task],
        'test:coverage': scripts['test:coverage'],
      },
    }),
  )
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

function writeScannerFixture(fixture: string) {
  const fixtureScripts = join(fixture, 'scripts/kit')
  mkdirSync(join(fixtureScripts, 'lib'), { recursive: true })
  mkdirSync(join(fixture, 'config/kit'), { recursive: true })
  for (const name of readdirSync(kitScripts)) {
    if (/^root-gate(?:-.*)?\.ts$/.test(name) && !name.endsWith('.test.ts')) {
      copyFileSync(join(kitScripts, name), join(fixtureScripts, name))
    }
  }
  for (const name of [
    ...Object.values(fastTasks),
    'check-lock-provenance.ts',
    'check-release-age-excludes.ts',
    'lib/jsonc-strict.ts',
  ]) {
    copyFileSync(join(kitScripts, name), join(fixtureScripts, name))
  }
  cpSync(join(kitScripts, 'lock-provenance'), join(fixtureScripts, 'lock-provenance'), {
    recursive: true,
  })
  for (const name of ['bunfig.gates.toml', 'lock-policy.json', 'zero-edit-zones.json']) {
    copyFileSync(join(kitRoot, 'config/kit', name), join(fixture, 'config/kit', name))
  }
  // The recipe requires a coverage task. Only its partition-list preflight should run here.
  writeFileSync(
    join(fixtureScripts, 'test-coverage.sh'),
    `[[ "\${COVERAGE_LIST_PARTS:-0}" == 1 ]] || exit 97\n`,
  )
  writeFileSync(
    join(fixture, 'bun.lock'),
    JSON.stringify({ lockfileVersion: 1, workspaces: { '': {} }, packages: {} }),
  )
  mkdirSync(join(fixture, 'empty'))
  mkdirSync(join(fixture, 'packages'))
  writeFileSync(
    join(fixture, 'packages/probe.ts'),
    '// biome-ignore lint/suspicious/noExplicitAny: probe\nexport const gateProbe: any = 1\n',
  )
  writeAdditionalProbes(fixture)
  // A Git hook exports GIT_DIR: an inherited environment would reinitialize the invoking repository.
  const git = spawnSync('git', ['init', '-q'], {
    cwd: fixture,
    env: { PATH: process.env.PATH, HOME: fixture },
    encoding: 'utf8',
  })
  assert.equal(git.status, 0, git.stderr)
}

function runTask(fixture: string, env: NodeJS.ProcessEnv) {
  const result = spawnSync(process.execPath, ['run', 'validate:full'], {
    cwd: fixture,
    env,
    encoding: 'utf8',
  })
  if (result.error) throw result.error
  return {
    status: result.status,
    stdout: result.stdout.replace(/"durationMs":\d+(?:\.\d+)?/g, '"durationMs":0'),
    stderr: result.stderr,
  }
}

function scannerParity(
  fixture: string,
  env: NodeJS.ProcessEnv,
  task: string,
  expected: RegExp,
  overrides: NodeJS.ProcessEnv[],
) {
  writeTaskRecipe(fixture, task)
  const baseline = runTask(fixture, env)
  assert.equal(baseline.status, 1, baseline.stderr)
  assert.match(baseline.stderr, expected)
  for (const change of overrides) {
    assert.deepEqual(
      runTask(fixture, { ...env, ...change }),
      baseline,
      `${task} must ignore ${Object.keys(change).join(', ')}`,
    )
  }
}

function scannerOverridesDoNotReachTasks() {
  const fixture = mkdtempSync(join(tmpdir(), 'kit-root-gate-env-'))
  try {
    writeScannerFixture(fixture)
    const empty = join(fixture, 'empty')
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: fixture }
    scannerParity(fixture, env, 'zero-edit', /upstreamCommit must be a full 40-char SHA/, [
      { ZERO_EDIT_ROOT: empty },
      { ZERO_EDIT_MODE: 'kit', ZERO_EDIT_HARNESS_SENTINEL: empty },
    ])
    scannerParity(fixture, env, 'debt:check', /FAIL: 1 untagged suppression/, [
      { DEBT_ROOT: empty },
      { DEBT_UNTAGGED_MODE: 'warn' },
    ])
    scannerParity(fixture, env, 'bun-version:check', /bun_version is forbidden/, [
      { BUN_VERSION_ROOT: empty },
    ])
    scannerParity(fixture, env, 'actions-pin:check', /unpinned ref `v4`/, [
      { ACTIONS_PIN_ROOT: empty },
    ])
  } finally {
    rmSync(fixture, { recursive: true, force: true })
  }
}

function taskEnvScrubsRootAndPolicyOverrides() {
  const names = [...scannerRoots, ...scannerEnvOverrides]
  const env = Object.fromEntries(names.map((name) => [name, '/empty']))
  const taskEnv = gateEnv({ ...env, BUN_OPTIONS: '--silent', PATH: '/tools' })
  assert.deepEqual(taskEnv, {
    PATH: '/tools',
    BUN_OPTIONS: '--silent --no-env-file',
    ROOT_GATE_INVOKER_BUN_OPTIONS: '--silent',
  })
}

scannerOverridesDoNotReachTasks()
taskEnvScrubsRootAndPolicyOverrides()
scannerPolicyIsReviewed()
policyGuardRecognizesAliasesAndLookups()
console.log('PASS Root gate scanner environment and policy inventory')
