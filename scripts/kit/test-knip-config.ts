import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  accessSync,
  constants,
  cpSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { copyLoader, declareOmission } from './lib/omission-fixture.ts'
import { git, write } from './lib/quality-gate-fixture.ts'
import { createSuite, tempDir } from './lib/self-test'

// CP-KNIP: a product's shadow file must not replace the protected knip.ts.
// This does not test package.json#knip merging; package.json is itself protected.
const kitRoot = resolve(import.meta.dir, '../..')
const knipBin = join(kitRoot, 'node_modules/.bin/knip')
accessSync(knipBin, constants.X_OK)
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const packageJson: { scripts: { knip?: string }; devDependencies: { knip?: string } } = JSON.parse(
  decoder.decode(readFileSync(join(kitRoot, 'package.json'))),
)
const tmp = tempDir('cp-knip-')
const suite = createSuite('CP-KNIP config pin summary')

function plant(name: string, shadow = '', override = '') {
  const dir = join(tmp, name)
  mkdirSync(join(dir, 'src'), { recursive: true })
  symlinkSync(join(kitRoot, 'node_modules'), join(dir, 'node_modules'))
  const knip = override || packageJson.scripts.knip
  assert.ok(
    knip !== undefined && packageJson.devDependencies.knip !== undefined,
    'Fixture requires the root Knip script and dependency',
  )
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({
      name: 'cp-knip-fixture',
      private: true,
      scripts: { knip },
      devDependencies: { knip: packageJson.devDependencies.knip },
    }),
  )
  writeFileSync(
    join(dir, 'knip.ts'),
    `export default {
  entry: ['src/index.ts'],
  project: ['src/**/*.ts'],
}
`,
  )
  writeFileSync(join(dir, 'src/index.ts'), 'export const used = 1\n')
  writeFileSync(join(dir, 'src/unused.ts'), 'export const orphan = 1\n')
  if (shadow)
    writeFileSync(join(dir, shadow), '{ "entry": ["src/**/*.ts"], "project": ["src/**/*.ts"] }\n')
  return dir
}

interface KnipResult {
  code: number
  stdout: Buffer
  stderr: Buffer
}

function reportsUnused({ code, stdout }: KnipResult) {
  if (code !== 1) return false
  try {
    const report: { issues?: { file?: string; files?: unknown }[] } = JSON.parse(
      decoder.decode(stdout),
    )
    return (
      Array.isArray(report?.issues) &&
      report.issues.some(
        (issue) =>
          issue?.file === 'src/unused.ts' && Array.isArray(issue.files) && issue.files.length > 0,
      )
    )
  } catch {
    return false
  }
}

function runKnip(cwd: string, throughPackageScript: boolean): KnipResult {
  const args = throughPackageScript ? ['run', 'knip'] : ['run', knipBin]
  const result = spawnSync(process.execPath, [...args, '--reporter', 'json'], { cwd })
  if (result.error) throw result.error
  assert.ok(result.status !== null, `Knip exited on signal ${result.signal}`)
  return { code: result.status, stdout: result.stdout, stderr: result.stderr }
}

function details({ code, stdout, stderr }: KnipResult) {
  return `rc=${code}\n${stdout}\n${stderr}`
}

function probeWorkspaceOverride(...omitted: string[]) {
  const tree = join(tmp, `omit-${omitted.join('-')}`)
  const apps = ['example-api', 'example-web', 'mcp-example', 'starter-api']
  write(join(tree, 'package.json'), '{"workspaces":["apps/*","packages/*"]}\n')
  write(join(tree, 'packages/auth/package.json'), '{"name":"@kit/auth"}\n')
  write(
    join(tree, 'config/kit/zero-edit-zones.json'),
    JSON.stringify({
      version: 1,
      protected_prefixes: apps.map((app) => `apps/${app}/`),
      omittable_apps: apps,
    }),
  )
  for (const app of apps)
    write(join(tree, 'apps', app, 'package.json'), JSON.stringify({ name: `@kit/${app}` }))
  mkdirSync(join(tree, 'scripts/kit/lib'), { recursive: true })
  cpSync(join(kitRoot, 'knip.ts'), join(tree, 'knip.ts'))
  copyLoader(kitRoot, tree)
  git(tree, 'init', '-q')
  git(tree, 'add', '.')
  const identity = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid']
  git(tree, ...identity, 'commit', '-qm', 'Kit')
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tree, encoding: 'utf8' }).trim()
  declareOmission(tree, commit, omitted)
  if (omitted.includes('example-api')) {
    write(join(tree, 'apps/product-api/package.json'), '{"name":"product-api"}\n')
    write(join(tree, 'config/product/coverage-partitions.txt'), 'apps/product-api 2\n')
  }
  git(tree, 'add', '-A')
  git(tree, ...identity, 'commit', '-qm', 'Product')
  const result = spawnSync(
    process.execPath,
    [
      '--no-env-file',
      '-e',
      `import config from './knip.ts'; console.log(JSON.stringify(config.workspaces))`,
    ],
    { cwd: tree, encoding: 'utf8' },
  )
  if (result.error) throw result.error
  assert.equal(result.status, 0, result.stderr)
  const log = result.stdout.trimEnd().split('\n')
  const workspaces: Record<string, unknown> = JSON.parse(log.pop() ?? '')
  return { log, workspaces }
}

try {
  console.log('== CP-KNIP config pin ==')
  const base = runKnip(plant('base'), true)
  suite.test('without a shadow, the root script reports the file knip.ts leaves unreachable', () =>
    assert.ok(
      reportsUnused(base),
      `expected rc=1 with src/unused.ts in Unused files, got ${details(base)}`,
    ),
  )
  for (const shadow of ['knip.json', 'knip.jsonc', '.knip.json', '.knip.jsonc']) {
    const dir = plant(`case${shadow}`, shadow)
    const bare = runKnip(dir, false)
    suite.test(`bare discovery loads a root ${shadow} before knip.ts (the shadow is live)`, () =>
      assert.equal(bare.code, 0, `Knip discovery changed; update this self-test: ${details(bare)}`),
    )
    if (bare.code !== 0) continue
    const pinned = runKnip(dir, true)
    suite.test(`root script ignores a root ${shadow} and loads knip.ts`, () =>
      assert.ok(
        reportsUnused(pinned),
        `expected src/unused.ts in Unused files: ${details(pinned)}`,
      ),
    )
  }

  // Export-only rows name the file without reporting it in the Unused-files category.
  const dir = plant('export-only', 'knip.json', 'knip --include-entry-exports')
  const bare = runKnip(dir, false)
  suite.test('export-only fixture: bare discovery loads root knip.json (shadow is live)', () =>
    assert.equal(bare.code, 0, details(bare)),
  )
  if (bare.code === 0) {
    const unpinned = runKnip(dir, true)
    suite.test(
      'reports_unused rejects export-only naming of src/unused.ts that a substring/rc=1 proxy would accept',
      () => {
        assert.equal(unpinned.code, 1, details(unpinned))
        assert.ok(unpinned.stdout.includes('src/unused.ts'), details(unpinned))
        assert.ok(!reportsUnused(unpinned), details(unpinned))
      },
    )
  }
  suite.test('example-web override disappears only when example-web is omitted', () => {
    const absent = probeWorkspaceOverride('example-web')
    const present = probeWorkspaceOverride('mcp-example')
    assert.deepEqual(absent.log, [
      'knip: skipped workspace override for omitted Kit App example-web',
    ])
    assert.deepEqual(present.log, [])
    const { 'apps/example-web': web, ...remaining } = present.workspaces
    assert.deepEqual(web, {
      ignoreIssues: { 'src/lib/flows.ts': ['exports', 'types'] },
      ignoreDependencies: ['playwright-core'],
    })
    assert.deepEqual(absent.workspaces, remaining)
    assert.ok(Object.hasOwn(remaining, '.'))
    assert.ok(Object.hasOwn(remaining, 'packages/ui'))
  })
  suite.test('example-api tooling entries follow the carried app', () => {
    const absent = probeWorkspaceOverride('example-api')
    const present = probeWorkspaceOverride('starter-api')
    assert.deepEqual(absent.log, [
      'knip: skipped workspace override for omitted Kit App example-api',
    ])
    assert.deepEqual(present.log, [])
    const { 'apps/example-api': api, ...remaining } = present.workspaces
    assert.deepEqual(api, { entry: ['src/app.ts', 'src/env.schema.ts', 'src/lib/openapi.ts'] })
    assert.deepEqual(absent.workspaces, remaining)
  })
  suite.test('the auth test support file needs an override only without either Kit API', () => {
    const { workspaces } = probeWorkspaceOverride('example-api', 'starter-api')
    assert.deepEqual(workspaces['packages/auth'], {
      entry: ['src/test/session-round-trips.ts'],
    })
  })
  await suite.finish()
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
