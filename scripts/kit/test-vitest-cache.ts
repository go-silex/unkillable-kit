import assert from 'node:assert/strict'
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { createSuite, run, tempDir } from './lib/self-test'
import { readPackageScripts } from './lib/self-test-launch-audit'

// Vitest keeps transformed modules in `node_modules/.vitest-cache` and clears them only when the
// hash of `bun.lock` changes. A run between a lock change and the install records the new hash
// beside modules built against the old tree, so the install that follows must not leave them in
// play, whatever installed that tree; it must not remove them under a run in progress either
// (go-silex/unkillable-kit#377).
const kitRoot = resolve(import.meta.dirname, '../..')
const rootScripts = readPackageScripts(readFileSync(join(kitRoot, 'package.json'), 'utf8'))
// The files the root install lifecycle scripts launch, copied to the same paths in a fixture.
const launched = {
  'config/kit/bunfig.gates.toml': join(kitRoot, 'config/kit/bunfig.gates.toml'),
  'scripts/kit/invalidate-vitest-cache.ts': join(kitRoot, 'scripts/kit/invalidate-vitest-cache.ts'),
}
const vitest = join(
  dirname(
    createRequire(join(kitRoot, 'packages/core/package.json')).resolve('vitest/package.json'),
  ),
  'vitest.mjs',
)
const suite = createSuite('Vitest module cache across installs')
const tmp = tempDir('vitest-cache.')
const home = join(tmp, 'home')
// No inherited Bun, npm, Node or Vitest setting reaches the fixture; the install stays offline.
const env = {
  PATH: process.env.PATH ?? '/usr/bin:/bin',
  HOME: home,
  XDG_CONFIG_HOME: home,
  TMPDIR: home,
}

function write(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}

/** A Bun workspace laid out like the Kit's, with the Kit's install lifecycle scripts. */
function workspace(name: string) {
  const fixture = join(tmp, name)
  const app = join(fixture, 'app')
  const scripts = Object.fromEntries(
    ['preinstall', 'postinstall'].flatMap((name) =>
      rootScripts[name] ? [[name, rootScripts[name]]] : [],
    ),
  )
  write(
    join(fixture, 'package.json'),
    `${JSON.stringify({ name: 'fixture', private: true, workspaces: ['app'], scripts })}\n`,
  )
  write(join(fixture, 'bunfig.toml'), '[install]\nlinker = "isolated"\n')
  for (const [path, source] of Object.entries(launched)) {
    mkdirSync(dirname(join(fixture, path)), { recursive: true })
    copyFileSync(source, join(fixture, path))
  }
  for (const [dep, version] of [
    ['dep-a', '1.0.0'],
    ['dep-b', '1.1.0'],
  ]) {
    write(
      join(fixture, dep, 'package.json'),
      `${JSON.stringify({ name: 'dep', version, type: 'module', main: 'index.js' })}\n`,
    )
    write(join(fixture, dep, 'index.js'), `export const version = '${dep}'\n`)
  }
  // The importer does not change with the dependency, so its cached transform outlives the install.
  write(join(app, 'src/use.js'), "export { version } from 'dep'\n")
  write(
    join(app, 'src/use.test.js'),
    "import { version } from './use.js'\ntest('loads the installed dependency', () => expect(version).toBe(process.env.EXPECTED_DEP))\n",
  )
  write(
    join(app, 'vitest.config.mjs'),
    "export default { test: { globals: true, include: ['src/**/*.test.js'] } }\n",
  )
  return {
    cache: join(fixture, 'node_modules/.vitest-cache'),
    depend(on: string) {
      write(
        join(app, 'package.json'),
        `${JSON.stringify({ name: 'app', private: true, type: 'module', dependencies: { dep: `file:../${on}` } })}\n`,
      )
    },
    install(...flags: string[]) {
      const args = [
        '--no-env-file',
        'install',
        '--offline',
        '--cache-dir',
        join(tmp, 'cache'),
        ...flags,
      ]
      const result = run(process.execPath, args, { cwd: fixture, env, mergeOutput: true })
      assert.equal(result.code, 0, result.stdout)
    },
    test(expected: string) {
      return run('node', [vitest, 'run'], {
        cwd: app,
        env: { ...env, EXPECTED_DEP: expected },
        mergeOutput: true,
      })
    },
  }
}

try {
  mkdirSync(home)
  suite.test('an install after a lock change leaves no module built against the old tree', () => {
    const fixture = workspace('lock-change')
    fixture.depend('dep-a')
    fixture.install()
    const first = fixture.test('dep-a')
    assert.equal(first.code, 0, first.stdout)

    // A merge brings the new lock; a test run happens before the install.
    fixture.depend('dep-b')
    fixture.install('--lockfile-only', '--ignore-scripts')
    const window = fixture.test('dep-b')
    assert.notEqual(window.code, 0, window.stdout)
    assert.match(window.stdout, /expected 'dep-a' to be 'dep-b'/)
    assert.ok(
      readdirSync(fixture.cache).length > 0,
      'precondition: Vitest keeps its module cache in node_modules/.vitest-cache',
    )

    fixture.install('--frozen-lockfile')
    const after = fixture.test('dep-b')
    assert.equal(after.code, 0, after.stdout)
  })

  suite.test(
    'an install after a tree change without the install scripts leaves no module of it',
    () => {
      const fixture = workspace('scripts-skipped')
      fixture.depend('dep-a')
      fixture.install()
      // An install without the root install scripts, as on a branch from before them.
      fixture.depend('dep-b')
      fixture.install('--ignore-scripts')
      const other = fixture.test('dep-b')
      assert.equal(other.code, 0, other.stdout)

      // Back on the first lock; a test run happens before the install.
      fixture.depend('dep-a')
      fixture.install('--lockfile-only', '--ignore-scripts')
      const window = fixture.test('dep-a')
      assert.match(window.stdout, /expected 'dep-b' to be 'dep-a'/)

      fixture.install('--frozen-lockfile')
      const after = fixture.test('dep-a')
      assert.equal(after.code, 0, after.stdout)
    },
  )

  suite.test('an install removes no module that a run in progress may read', () => {
    const fixture = workspace('no-change')
    fixture.depend('dep-a')
    fixture.install()
    // With no cache to mark, the install leaves nothing of its own in node_modules.
    assert.deepEqual(
      readdirSync(dirname(fixture.cache)).filter((name) => name.startsWith('.vitest-cache')),
      [],
    )
    const first = fixture.test('dep-a')
    assert.equal(first.code, 0, first.stdout)
    const cached = readdirSync(fixture.cache).sort()
    assert.ok(cached.length > 0, 'precondition: the run filled the module cache')

    fixture.install('--frozen-lockfile')
    assert.deepEqual(readdirSync(fixture.cache).sort(), cached)
    const next = fixture.test('dep-a')
    assert.equal(next.code, 0, next.stdout)
  })

  const hostedCases = [
    ['', '', false],
    ['true', '', false],
    ['true', 'false', false],
    ['', 'true', true],
    ['true', 'true', true],
  ] as const

  const envVars = (ci: string, actions: string): NodeJS.ProcessEnv => ({
    ...(ci && { CI: ci }),
    ...(actions && { GITHUB_ACTIONS: actions }),
  })

  suite.test(
    'ciMaxWorkers uses 100% only on GitHub Actions and turbo tracks GITHUB_ACTIONS',
    () => {
      const mod = JSON.stringify(join(kitRoot, 'packages/config/vitest-workers.mts'))
      const code = `import { ciMaxWorkers } from ${mod}; console.log(String(ciMaxWorkers))`
      for (const [ci, actions, hosted] of hostedCases) {
        const probe = run(process.execPath, ['--no-env-file', '-e', code], {
          cwd: kitRoot,
          env: { ...env, ...envVars(ci, actions) },
        })
        assert.equal(probe.code, 0, probe.stderr || probe.stdout)
        assert.equal(probe.stdout.trim(), hosted ? '100%' : 'undefined')
      }
      const turbo = Bun.JSONC.parse(readFileSync(join(kitRoot, 'turbo.jsonc'), 'utf8')) as {
        tasks?: { test?: { env?: string[] } }
      }
      assert.ok(
        turbo.tasks?.test?.env?.includes('GITHUB_ACTIONS'),
        'turbo.jsonc tasks.test.env must include GITHUB_ACTIONS',
      )
    },
  )

  suite.test('makeCoverage and coverage output skip HTML only on GitHub Actions', () => {
    const mod = JSON.stringify(join(kitRoot, 'packages/config/vitest-coverage.mts'))
    const code = `import { makeCoverage } from ${mod}; console.log(JSON.stringify(makeCoverage('probe').reporter))`
    const tree = join(tmp, 'coverage-output')
    const kitScripts = join(kitRoot, 'scripts/kit')
    const kitConfig = join(kitRoot, 'config/kit')
    const scriptFiles =
      'test-coverage.ts print-coverage-summary.ts root-gate-enrollment.ts root-gate-coverage-weights.ts root-gate-coverage-command.ts resolve-tree-identity.ts lib/kit-apps.ts lib/checkout-ls-files.ts lib/checkout-integrity.ts lib/jsonc-strict.ts'.split(
        ' ',
      )
    for (const file of scriptFiles) {
      mkdirSync(dirname(join(tree, 'scripts/kit', file)), { recursive: true })
      copyFileSync(join(kitScripts, file), join(tree, 'scripts/kit', file))
    }
    for (const file of ['zero-edit-zones.json', 'bunfig.gates.toml']) {
      mkdirSync(join(tree, 'config/kit'), { recursive: true })
      copyFileSync(join(kitConfig, file), join(tree, 'config/kit', file))
    }
    const cfg = '--config=config/kit/bunfig.gates.toml'
    const runner = ['--no-env-file', cfg, 'scripts/kit/test-coverage.ts']
    const listed = run(process.execPath, runner, {
      cwd: kitRoot,
      env: { ...env, COVERAGE_LIST_KIT: '1' },
    })
    assert.equal(listed.code, 0, listed.stderr)
    const rootPkg = '{"name":"fixture","private":true,"workspaces":["apps/*","packages/*"]}\n'
    write(join(tree, 'package.json'), rootPkg)
    for (const ws of listed.stdout.trim().split('\n'))
      write(join(tree, ws, 'package.json'), '{"name":"ws","scripts":{"test:coverage":"vitest"}}\n')
    const bunx = join(tree, 'bin/bunx')
    const pct =
      '{"statements":{"pct":91.2},"branches":{"pct":84.5},"functions":{"pct":88},"lines":{"pct":92.1}}'
    write(
      bunx,
      `#!/bin/sh\nmkdir -p ../../coverage/$(basename "$PWD")\necho '{"total":${pct}}' > ../../coverage/$(basename "$PWD")/coverage-summary.json\n`,
    )
    chmodSync(bunx, 0o700)
    const covEnv = {
      ...env,
      COVERAGE_ONLY: 'apps/example-api',
      PATH: `${join(tree, 'bin')}:${env.PATH}`,
    }
    for (const [ci, actions, hosted] of hostedCases) checkMode(ci, actions, hosted)

    function checkMode(ci: string, actions: string, hosted: boolean) {
      const vars = envVars(ci, actions)
      const probe = run(process.execPath, ['--no-env-file', '-e', code], {
        cwd: kitRoot,
        env: { ...env, ...vars },
      })
      const reporters = hosted ? ['text', 'json-summary'] : ['text', 'html', 'json-summary']
      assert.equal(probe.code, 0, probe.stderr || probe.stdout)
      assert.deepEqual(JSON.parse(probe.stdout.trim()), reporters)
      const out = run(process.execPath, runner, { cwd: tree, env: { ...covEnv, ...vars } })
      assert.equal(out.code, 0, out.stderr || out.stdout)
      const htmlPath = 'coverage/example-api/index.html'
      const jsonPath = 'coverage/example-api/coverage-summary.json'
      const present = hosted
        ? [jsonPath, 'JSON summaries: coverage/<package>/coverage-summary.json']
        : [htmlPath, 'HTML reports: coverage/<package>/index.html']
      const absent = hosted ? ['index.html', 'HTML reports:'] : [jsonPath, 'JSON summaries:']
      assert.match(out.stdout, hosted ? /\blines\s+summary\b/ : /\blines\s+html\b/)
      for (const s of present) assert.ok(out.stdout.includes(s), out.stdout)
      for (const s of absent) assert.ok(!out.stdout.includes(s), out.stdout)
    }
  })
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
await suite.finish()
