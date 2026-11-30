import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { createSuite, run, tempDir } from './lib/self-test'
import { readPackageScripts } from './lib/self-test-launch-audit'

// Vitest keeps transformed modules in `node_modules/.vitest-cache` and clears them only when the
// hash of `bun.lock` changes. A run between a lock change and the install records the new hash
// beside modules built against the old tree, so the install that follows must not leave them in
// play (go-silex/unkillable-kit#377).
const kitRoot = resolve(import.meta.dirname, '../..')
const rootScripts = readPackageScripts(readFileSync(join(kitRoot, 'package.json'), 'utf8'))
const vitest = join(
  dirname(
    createRequire(join(kitRoot, 'packages/core/package.json')).resolve('vitest/package.json'),
  ),
  'vitest.mjs',
)
const suite = createSuite('Vitest module cache across installs')
const tmp = tempDir('vitest-cache.')
const fixture = join(tmp, 'fixture')
const app = join(fixture, 'app')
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

function install(...flags: string[]) {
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
}

function depend(on: string) {
  write(
    join(app, 'package.json'),
    `${JSON.stringify({ name: 'app', private: true, type: 'module', dependencies: { dep: `file:../${on}` } })}\n`,
  )
}

function test(expected: string) {
  return run('node', [vitest, 'run'], {
    cwd: app,
    env: { ...env, EXPECTED_DEP: expected },
    mergeOutput: true,
  })
}

try {
  mkdirSync(home)
  // The Kit's install lifecycle scripts, on a workspace that Bun lays out like the Kit's.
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
  for (const [name, version] of [
    ['dep-a', '1.0.0'],
    ['dep-b', '1.1.0'],
  ]) {
    write(
      join(fixture, name, 'package.json'),
      `${JSON.stringify({ name: 'dep', version, type: 'module', main: 'index.js' })}\n`,
    )
    write(join(fixture, name, 'index.js'), `export const version = '${name}'\n`)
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

  suite.test('an install after a lock change leaves no module built against the old tree', () => {
    depend('dep-a')
    install()
    const first = test('dep-a')
    assert.equal(first.code, 0, first.stdout)

    // A merge brings the new lock; a test run happens before the install.
    depend('dep-b')
    install('--lockfile-only', '--ignore-scripts')
    const window = test('dep-b')
    assert.notEqual(window.code, 0, window.stdout)
    assert.match(window.stdout, /expected 'dep-a' to be 'dep-b'/)
    assert.ok(
      existsSync(join(fixture, 'node_modules/.vitest-cache')),
      'precondition: Vitest keeps its module cache in node_modules/.vitest-cache',
    )

    install('--frozen-lockfile')
    const after = test('dep-b')
    assert.equal(after.code, 0, after.stdout)
  })
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
suite.finish()
