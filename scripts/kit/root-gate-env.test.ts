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
import { gateEnv, recipeTasks, rootGateLaunch, scannerEnvOverrides } from './root-gate-recipe'

const kitScripts = import.meta.dirname
const kitRoot = join(kitScripts, '../..')
const { scripts }: { scripts: Record<string, string> } = JSON.parse(
  readFileSync(join(kitRoot, 'package.json'), 'utf8'),
)

function scannerRootReads(source: string, shell: boolean): string[] {
  const names = new Set<string>()
  if (shell) {
    for (const [, name] of source.matchAll(/\$(?:\{[!#]?)?([A-Z][A-Z0-9_]*_ROOT)\b/g)) {
      names.add(name)
    }
  }
  // Also read JS/TS syntax in the Bash scanners' heredocs.
  const access =
    /\b(?:process|Bun)\s*\.\s*env\s*(?:\.\s*([A-Z][A-Z0-9_]*_ROOT)\b|\[\s*(['"`])([A-Z][A-Z0-9_]*_ROOT)\2\s*\])/g
  for (const [, dot, , bracket] of source.matchAll(access)) names.add(dot ?? bracket)
  const destructuring = /\{([^{}]*)\}\s*=\s*(?:process|Bun)\s*\.\s*env\b/g
  for (const [, properties] of source.matchAll(destructuring)) {
    const rootProperty = /(?:^|,)\s*['"]?([A-Z][A-Z0-9_]*_ROOT)\b['"]?\s*(?=[:,=]|$)/g
    for (const [, name] of properties.matchAll(rootProperty)) {
      names.add(name)
    }
  }
  return [...names]
}

function* scannerSourcePaths(fullCommands: string[]) {
  // Inventory Kit sources rather than keeping a second copy of the gate's transitive task graph.
  // Some full-lane commands are named test-* but are gate tasks, not tooling self-tests.
  for (const entry of readdirSync(kitScripts, { recursive: true, withFileTypes: true })) {
    if (!(entry.isFile() && /\.(?:sh|[cm]?[jt]sx?)$/.test(entry.name))) continue
    if (entry.name.includes('.test.')) continue
    const path = relative(kitScripts, join(entry.parentPath, entry.name))
    if (
      entry.name.startsWith('test-') &&
      !fullCommands.some((command) => command.includes(`scripts/kit/${path}`))
    )
      continue
    yield path
  }
}

function scannerRootsAreListed() {
  assert.deepEqual(
    scannerRootReads(
      [
        `echo "\${BRACED_ROOT:-.}" "$BARE_ROOT"`,
        'const a = process.env.DOT_ROOT; const b = Bun.env["BRACKET_ROOT"]',
        "const {\n  ALIASED_ROOT: root, 'QUOTED_ROOT': other, DEFAULT_ROOT = '.'\n} = process.env",
      ].join('\n'),
      true,
    ),
    [
      'BRACED_ROOT',
      'BARE_ROOT',
      'DOT_ROOT',
      'BRACKET_ROOT',
      'ALIASED_ROOT',
      'QUOTED_ROOT',
      'DEFAULT_ROOT',
    ],
  )
  assert.deepEqual(scannerRootReads(`const local = \`\${NOT_ENV_ROOT}\``, false), [])

  const shellLocals: Record<string, string> = {
    'check_lib.sh:FIND_ROOT': 'Set by both quality scanners before use.',
    'deny-upstream-push.sh:REPO_ROOT': 'Computed from Git, with a script-path fallback.',
    'dogfood-zero-edit.sh:SOURCE_ROOT': 'Set by the dogfood fixture builder.',
    'extract-dry-run.sh:GATE_ROOT': 'Computed from the installed script path.',
    'kit-schema-sync.sh:SOURCE_ROOT': 'Read from the schema catalog.',
  }
  const stripped = new Set<string>(scannerEnvOverrides)
  const fullCommands = recipeTasks(scripts['validate:full']).map((task) => scripts[task])
  const missing: string[] = []
  for (const path of scannerSourcePaths(fullCommands)) {
    const shell = path.endsWith('.sh')
    for (const name of scannerRootReads(readFileSync(join(kitScripts, path), 'utf8'), shell)) {
      if (!(stripped.has(name) || (shell && Object.hasOwn(shellLocals, `${path}:${name}`)))) {
        missing.push(`${path}:${name}`)
      }
    }
  }
  assert.deepEqual(missing.sort(), [], 'List new scanner roots in scannerEnvOverrides')
}

function writeDebtFixture(fixture: string) {
  const fixtureScripts = join(fixture, 'scripts/kit')
  mkdirSync(join(fixtureScripts, 'lib'), { recursive: true })
  mkdirSync(join(fixture, 'config/kit'), { recursive: true })
  for (const name of readdirSync(kitScripts)) {
    if (/^root-gate(?:-.*)?\.ts$/.test(name) && !name.endsWith('.test.ts')) {
      copyFileSync(join(kitScripts, name), join(fixtureScripts, name))
    }
  }
  for (const name of [
    'check-debt.ts',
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
    join(fixture, 'package.json'),
    JSON.stringify({
      private: true,
      trustedDependencies: [],
      scripts: {
        'validate:full': `${rootGateLaunch} debt:check test:coverage`,
        'debt:check': scripts['debt:check'],
        'test:coverage': scripts['test:coverage'],
      },
    }),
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
}

function scannerOverridesDoNotReachTasks() {
  const fixture = mkdtempSync(join(tmpdir(), 'kit-root-gate-env-'))
  try {
    writeDebtFixture(fixture)
    const empty = join(fixture, 'empty')
    const env = { ...process.env }
    for (const name of Object.keys(env)) {
      if (name.startsWith('COVERAGE_')) delete env[name]
    }
    for (const name of ['BUN_OPTIONS', 'ROOT_GATE_INVOKER_BUN_OPTIONS', ...scannerEnvOverrides]) {
      delete env[name]
    }
    const runDebt = (overrides: NodeJS.ProcessEnv) => {
      const result = spawnSync(process.execPath, ['run', 'validate:full'], {
        cwd: fixture,
        env: { ...env, ...overrides },
        encoding: 'utf8',
      })
      if (result.error) throw result.error
      return {
        status: result.status,
        stdout: result.stdout.replace(/"durationMs":\d+(?:\.\d+)?/, '"durationMs":0'),
        stderr: result.stderr,
      }
    }
    const baseline = runDebt({})
    assert.equal(baseline.status, 1, baseline.stderr)
    assert.match(baseline.stderr, /FAIL: 1 untagged suppression/)
    assert.match(baseline.stderr, /packages\/probe\.ts:1/)
    assert.deepEqual(runDebt({ DEBT_ROOT: empty }), baseline, 'DEBT_ROOT must not move the scan')
    assert.deepEqual(
      runDebt({ DEBT_UNTAGGED_MODE: 'warn' }),
      baseline,
      'DEBT_UNTAGGED_MODE must not downgrade the finding',
    )
    const overrides = Object.fromEntries(scannerEnvOverrides.map((name) => [name, empty]))
    const taskEnv = gateEnv({ ...env, ...overrides })
    assert.deepEqual(
      scannerEnvOverrides.filter((name) => Object.hasOwn(taskEnv, name)),
      [],
    )
  } finally {
    rmSync(fixture, { recursive: true, force: true })
  }
}

scannerRootsAreListed()
scannerOverridesDoNotReachTasks()
console.log('PASS Root gate scanner environment and root inventory')
