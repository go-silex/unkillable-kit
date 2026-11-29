import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  accessSync,
  constants,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { createSuite, tempDir } from './lib/self-test'

// CP-KNIP: a product's shadow file must not replace the protected knip.ts.
// This does not test package.json#knip merging; package.json is itself protected.
const root = resolve(import.meta.dir, '../..')
const knipBin = join(root, 'node_modules/.bin/knip')
accessSync(knipBin, constants.X_OK)
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const packageJson: { scripts: { knip?: string }; devDependencies: { knip?: string } } = JSON.parse(
  decoder.decode(readFileSync(join(root, 'package.json'))),
)
const tmp = tempDir('cp-knip-')
const suite = createSuite('CP-KNIP config pin summary')

function plant(name: string, shadow = '', override = '') {
  const dir = join(tmp, name)
  mkdirSync(join(dir, 'src'), { recursive: true })
  symlinkSync(join(root, 'node_modules'), join(dir, 'node_modules'))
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
  const args = throughPackageScript ? ['--bun', 'run', '--silent', 'knip'] : ['run', knipBin]
  const result = spawnSync(
    process.execPath,
    [
      '--no-env-file',
      `--config=${join(root, 'config/kit/bunfig.gates.toml')}`,
      ...args,
      '--reporter',
      'json',
    ],
    { cwd },
  )
  if (result.error) throw result.error
  assert.ok(result.status !== null, `Knip exited on signal ${result.signal}`)
  return { code: result.status, stdout: result.stdout, stderr: result.stderr }
}

function details({ code, stdout, stderr }: KnipResult) {
  return `rc=${code}\n${stdout}\n${stderr}`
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
  suite.finish()
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
