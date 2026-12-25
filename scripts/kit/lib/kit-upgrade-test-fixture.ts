import assert from 'node:assert/strict'
import { copyFileSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { chomp, run } from './self-test'

const lockScript = 'scripts/kit/check-lock-ranges.ts'
const gateConfig = 'config/kit/bunfig.gates.toml'

export type CommandResult = { code: number; stdout: string; stderr: string }

export function write(base: string, path: string, bytes: string, mode?: number) {
  const dest = join(base, path)
  mkdirSync(dirname(dest), { recursive: true })
  writeFileSync(dest, bytes, { mode })
}

export function passed(result: CommandResult) {
  assert.equal(result.code, 0, result.stdout + result.stderr)
  return chomp(result.stdout)
}

export function refused(result: CommandResult, notice?: RegExp, expected?: number) {
  if (expected !== undefined) assert.equal(result.code, expected, result.stdout)
  else assert.notEqual(result.code, 0, result.stdout)
  if (notice) assert.match(result.stdout, notice)
  return result.stdout
}

export function reusableOmissionFixture(
  apps: string[],
  stableLayout: boolean,
  options: { manifests?: () => void; lock?: () => void; graphPackages?: boolean },
) {
  return (
    apps.length === 1 &&
    apps[0] === 'demo' &&
    !stableLayout &&
    !options.manifests &&
    !options.lock &&
    !options.graphPackages
  )
}

export function writeUpgradeTestBun(tmp: string, flags: string[]) {
  writeFileSync(join(tmp, 'harness-sentinel'), '')
  writeFileSync(
    join(tmp, 'fixture-bun'),
    `#!${process.execPath}
import { appendFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
const args = process.argv.slice(2)
appendFileSync(process.env.KIT_UPGRADE_TEST_LOG, args.join(' ') + '\\n')
const install = args[0] === 'install' && args[1] === '--frozen-lockfile'
const check = args[0] === 'run' && args[1] === 'lock-ranges:check'
if ((install && process.env.FAIL_FROZEN === '1') || (check && process.env.FAIL_LOCK === '1')) process.exit(1)
const zero = args[0] === 'run' && args[1] === 'zero-edit'
const rewrite = args.includes('--offline')
const provenance = args[0] === 'run' && args[1] === 'lock-provenance:check'
if (provenance && process.env.FAIL_PROVENANCE === '1') process.exit(1)
if ((process.env.REAL_LOCK === '1' && (install || check || rewrite || provenance)) || (process.env.REAL_ZERO_EDIT === '1' && zero)) {
  const script = check ? '${lockScript}' : provenance ? 'scripts/kit/check-lock-provenance.ts' : zero ? 'scripts/kit/check-zero-edit-zones.ts' : undefined
  const result = spawnSync(process.execPath, script ? [...${JSON.stringify(flags)}, 'run', script] : args, { stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.signal) process.kill(process.pid, result.signal)
  if (check && result.status === 0 && process.env.DIRTY_AFTER_CHECK === '1') appendFileSync('bun.lock', '\\n')
  process.exitCode = result.status ?? 1
}
`,
    { mode: 0o755 },
  )
}

export function createUpgradeHoistFixtures(
  root: string,
  tmp: string,
  flags: string[],
  env: NodeJS.ProcessEnv,
) {
  const templates = new Map<boolean, string>()
  return (seed: string, graphPackages: boolean) => {
    let template = templates.get(graphPackages)
    if (!template) {
      template = join(tmp, graphPackages ? 'hoist-graph-template' : 'hoist-template')
      const result = run(
        'bun',
        [
          ...flags.map((flag) =>
            flag.startsWith('--config=') ? `--config=${join(root, gateConfig)}` : flag,
          ),
          join(root, 'scripts/kit/lib/build-hoist-fixture.ts'),
          template,
          join(tmp, 'cache'),
          join(root, lockScript),
          ...(graphPackages ? ['--with-graph-packages'] : []),
        ],
        { cwd: tmp, env },
      )
      assert.equal(result.code, 0, result.stdout + result.stderr)
      for (const path of [
        'node_modules',
        '.pkg',
        '.hermetic-home',
        'apps/a/node_modules',
        'apps/b/node_modules',
      ]) {
        rmSync(join(template, path), { recursive: true, force: true })
      }
      templates.set(graphPackages, template)
    }
    cpSync(template, seed, { recursive: true })
    const write = (path: string, content: string) => {
      const dest = join(seed, path)
      mkdirSync(dirname(dest), { recursive: true })
      writeFileSync(dest, content)
    }
    const copy = (path: string) => {
      const dest = join(seed, path)
      mkdirSync(dirname(dest), { recursive: true })
      copyFileSync(join(root, path), dest)
    }
    write('.gitignore', 'node_modules/\n.pkg/\n.hermetic-home/\n')
    copy(lockScript)
    // lock-ranges:check reads omitted Kit Apps through the loader (ADR-0027 open point 4).
    for (const lib of ['materialize-tree', 'omitted-lock-rows']) copy(`scripts/kit/lib/${lib}.ts`)
    write(gateConfig, '')
    const pkg = JSON.parse(readFileSync(join(seed, 'package.json'), 'utf8'))
    pkg.scripts = {
      ...pkg.scripts,
      'lock-ranges:check': `bun ${flags.join(' ')} run ${lockScript}`,
      'zero-edit': 'bun -e "process.exit(0)"',
    }
    write('package.json', `${JSON.stringify(pkg, null, 2)}\n`)
  }
}
