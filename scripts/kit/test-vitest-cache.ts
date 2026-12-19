import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

  suite.test(
    'ciMaxWorkers uses 100% only on GitHub Actions and turbo tracks GITHUB_ACTIONS',
    () => {
      const workerModule = join(kitRoot, 'packages/config/vitest-workers.mts')
      for (const [ci, actions, expected] of [
        ['', '', 'undefined'],
        ['true', '', 'undefined'],
        ['true', 'false', 'undefined'],
        ['', 'true', '100%'],
        ['true', 'true', '100%'],
      ] as const) {
        const probeEnv: NodeJS.ProcessEnv = { ...env }
        if (ci) probeEnv.CI = ci
        if (actions) probeEnv.GITHUB_ACTIONS = actions
        const probe = run(
          process.execPath,
          [
            '--no-env-file',
            '-e',
            `import { ciMaxWorkers } from ${JSON.stringify(workerModule)}; console.log(String(ciMaxWorkers))`,
          ],
          { cwd: kitRoot, env: probeEnv },
        )
        assert.equal(probe.code, 0, probe.stderr || probe.stdout)
        assert.equal(probe.stdout.trim(), expected)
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

  suite.test('makeCoverage skips html reporter only on GitHub Actions', () => {
    const coverageModule = join(kitRoot, 'packages/config/vitest-coverage.mts')
    for (const [ci, actions, expected] of [
      ['', '', ['text', 'html', 'json-summary']],
      ['true', '', ['text', 'html', 'json-summary']],
      ['true', 'false', ['text', 'html', 'json-summary']],
      ['', 'true', ['text', 'json-summary']],
      ['true', 'true', ['text', 'json-summary']],
    ] as const) {
      const probeEnv: NodeJS.ProcessEnv = { ...env }
      if (ci) probeEnv.CI = ci
      if (actions) probeEnv.GITHUB_ACTIONS = actions
      const probe = run(
        process.execPath,
        [
          '--no-env-file',
          '-e',
          `import { makeCoverage } from ${JSON.stringify(coverageModule)}; console.log(JSON.stringify(makeCoverage('probe').reporter))`,
        ],
        { cwd: kitRoot, env: probeEnv },
      )
      assert.equal(probe.code, 0, probe.stderr || probe.stdout)
      assert.deepEqual(JSON.parse(probe.stdout.trim()), expected)
    }
  })
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
suite.finish()
