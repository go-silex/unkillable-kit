import './lib/hermetic-git-preload'

import assert from 'node:assert/strict'
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { createGateLaunch } from './lib/gate-launch'
import { hermeticGitEnv } from './lib/hermetic-git'
import { createSuite, run, type SelfTestSuite, tempDir } from './lib/self-test'

const kitRoot = resolve(import.meta.dir, '../..')
const scanner = join(import.meta.dir, 'typecheck-reference.ts')
const tsc = join(kitRoot, 'node_modules/.bin/tsc')
const { flags } = createGateLaunch(kitRoot, scanner)
const env = hermeticGitEnv()
delete env.GITHUB_REPOSITORY
delete env.TYPECHECK_REFERENCE_ROOT

const suite: SelfTestSuite = createSuite('typecheck gate self-test')

function assertCase(
  name: string,
  expected: number | 'nonzero',
  markers: string,
  command: string,
  args: string[],
  cwd?: string,
  caseEnv = env,
) {
  suite.test(name, () => {
    const { code, stdout } = run(command, args, { cwd, env: caseEnv, mergeOutput: true })
    if (expected === 'nonzero') assert.notEqual(code, 0, stdout)
    else assert.equal(code, expected, stdout)
    for (const marker of markers.split('\n')) {
      if (marker.startsWith('!')) {
        assert.ok(
          !stdout.includes(marker.slice(1)),
          `unexpected marker ${marker.slice(1)}\n${stdout}`,
        )
      } else {
        assert.ok(stdout.includes(marker), `missing marker ${marker}\n${stdout}`)
      }
    }
  })
}

function seedError(tree: string) {
  mkdirSync(join(tree, 'src'), { recursive: true })
  writeFileSync(
    join(tree, 'tsconfig.json'),
    '{"compilerOptions":{"strict":true},"include":["src"]}\n',
  )
  writeFileSync(join(tree, 'src/index.ts'), "export const n: number = 'x'\n")
}

function readManifest(path: string): { scripts?: Record<string, string>; workspaces: string[] } {
  return JSON.parse(readFileSync(path, 'utf8'))
}

function writeWorkspaceManifest(workspace: string, shadow = false) {
  const typecheck = readManifest(join(kitRoot, 'packages/core/package.json')).scripts?.typecheck
  assert.equal(typeof typecheck, 'string', 'missing live core typecheck script')
  // Bun forwards -p to the shadowing script; the comment makes exit 0 ignore those arguments.
  const scripts = shadow
    ? { typecheck, check: 'exit 0 # ignore forwarded arguments' }
    : { typecheck }
  writeFileSync(
    join(workspace, 'package.json'),
    `${JSON.stringify({ name: 'typecheck-fixture', scripts })}\n`,
  )
}

function writeRootManifest(tree: string, workspaces: string[] | null, tooling: string) {
  const typecheck = readManifest(join(kitRoot, 'package.json')).scripts?.['typecheck:reference']
  assert.equal(typeof typecheck, 'string', 'missing live reference script')
  writeFileSync(
    join(tree, 'package.json'),
    `${JSON.stringify({
      workspaces,
      scripts: { 'typecheck:tooling': tooling, 'typecheck:reference': typecheck },
    })}\n`,
  )
}

function checkLiveFlags() {
  const rootManifest = join(kitRoot, 'package.json')
  const { workspaces } = readManifest(rootManifest)
  // The selector already enrolls every workspace package manifest on Product PRs.
  const manifests = [
    rootManifest,
    ...workspaces.flatMap((pattern) => [
      ...new Bun.Glob(`${pattern}/package.json`).scanSync({ cwd: kitRoot, absolute: true }),
    ]),
  ]
  for (const path of manifests) {
    const { scripts } = readManifest(path)
    const task = path === rootManifest ? 'typecheck:tooling' : 'typecheck'
    const commands = (scripts?.[task] ?? '')
      .split('&&')
      .filter((line) => /\bbun\s+check\b/.test(line))
    if (path === rootManifest) assert.ok(commands.length > 0, `${path} ${task}: no bun check`)
    for (const command of commands) {
      assert.ok(
        command.trim().split(/\s+/).includes('--no-script'),
        `${path} ${task}: missing --no-script in ${command.trim()}`,
      )
    }
  }
}

function git(tree: string, ...args: string[]) {
  const { code, stderr } = run('git', args, { cwd: tree, env })
  assert.equal(code, 0, stderr)
}

function assertReference(
  name: string,
  expected: number,
  markers: string,
  tree: string,
  caseEnv = env,
) {
  assertCase(
    name,
    expected,
    markers,
    'bun',
    [...flags, 'run', join(tree, 'scripts/kit/typecheck-reference.ts')],
    undefined,
    caseEnv,
  )
}

console.log('== typecheck gate self-test ==')
const tmp = tempDir('typecheck-gate.')
try {
  const workspace = join(tmp, 'workspace')
  seedError(workspace)
  writeWorkspaceManifest(workspace)
  assertCase(
    'live workspace checker surfaces TS2322',
    'nonzero',
    'error TS2322',
    'bun',
    ['run', 'typecheck'],
    workspace,
  )
  assertCase(
    'tsc reports the same diagnostic',
    'nonzero',
    'error TS2322',
    tsc,
    ['--noEmit', '--pretty', 'false', '-p', 'tsconfig.json'],
    workspace,
  )

  writeWorkspaceManifest(workspace, true)
  assertCase(
    'manifest check script cannot replace the gate',
    'nonzero',
    'error TS2322',
    'bun',
    ['run', 'typecheck'],
    workspace,
  )
  assertCase(
    'dropping --no-script lets the manifest check script hide the error',
    0,
    '!TS2322',
    'bun',
    ['check', '-p', 'tsconfig.json'],
    workspace,
  )
  suite.test('all live Bun checker commands pass --no-script', checkLiveFlags)

  const tree = join(tmp, 'tree')
  const workspaceX = join(tree, 'packages/x')
  seedError(tree)
  renameSync(join(tree, 'src/index.ts'), join(tree, 'src/root.ts'))
  seedError(workspaceX)
  writeWorkspaceManifest(workspaceX)
  const tooling = 'bun check --no-script --no-pretty -p tsconfig.json'
  writeRootManifest(tree, ['packages/*'], tooling)
  mkdirSync(join(tree, 'config/kit'), { recursive: true })
  mkdirSync(join(tree, 'config/product'), { recursive: true })
  mkdirSync(join(tree, 'scripts/kit'), { recursive: true })
  const kitConfig = join(kitRoot, 'config/kit')
  for (const file of ['zero-edit-zones.json', 'bunfig.gates.toml']) {
    copyFileSync(join(kitConfig, file), join(tree, 'config/kit', file))
  }
  copyFileSync(scanner, join(tree, 'scripts/kit/typecheck-reference.ts'))
  copyFileSync(
    join(import.meta.dir, 'resolve-tree-identity.ts'),
    join(tree, 'scripts/kit/resolve-tree-identity.ts'),
  )
  symlinkSync(join(kitRoot, 'node_modules'), join(tree, 'node_modules'))
  git(tree, 'init', '-q')
  git(tree, 'remote', 'add', 'origin', 'https://github.com/example/acme-product.git')
  const marker = join(tree, 'config/product/inheritance.json')
  writeFileSync(marker, `{"version":1,"upstreamCommit":"${'1'.padStart(40, '0')}"}\n`)
  assertReference(
    'Product reference skips both broken projects',
    0,
    'typecheck-reference: skipped (Product tree\n!error TS',
    tree,
  )

  rmSync(marker)
  const diagnostics = [
    'src/root.ts(1,14): error TS2322',
    'packages/x/src/index.ts(1,14): error TS2322',
    'tsc output (exit 1):',
    'bun check output (exit 1):',
    '2 project(s); tsc ',
    '2 failed, 0 divergence(s)',
  ].join('\n')
  assertReference('Kit reference checks both projects', 1, diagnostics, tree, {
    ...env,
    GITHUB_REPOSITORY: 'go-silex/unkillable-kit',
  })
  assertReference(
    'unclassifiable tree still checks both projects',
    1,
    `${diagnostics}\ntree classification failed; running reference:\ncannot classify repo`,
    tree,
  )

  git(tree, 'remote', 'set-url', 'origin', 'https://github.com/go-silex/unkillable-kit.git')
  const clean = join(tmp, 'clean')
  cpSync(tree, clean, { recursive: true, verbatimSymlinks: true })
  writeFileSync(join(clean, 'src/root.ts'), 'export const n: number = 1\n')
  writeFileSync(join(clean, 'packages/x/src/index.ts'), 'export const n: number = 1\n')
  assertReference('alternate checkout is clean', 0, '0 failed, 0 divergence(s)', clean)
  writeFileSync(join(tree, '.env'), `TYPECHECK_REFERENCE_ROOT="${clean}"\n`)
  assertCase(
    'outer package script cannot redirect reference through .env',
    1,
    diagnostics,
    'bun',
    ['run', 'typecheck:reference'],
    tree,
  )

  // Bun follows references without --build; tsc -p on a references-only solution does not.
  const solution = join(clean, 'packages/x')
  writeFileSync(
    join(solution, 'package.json'),
    '{"scripts":{"typecheck":"bun check --no-script --no-pretty -p tsconfig.json"}}\n',
  )
  writeFileSync(join(solution, 'tsconfig.json'), '{"files":[],"references":[{"path":"./sub"}]}\n')
  seedError(join(solution, 'sub'))
  writeFileSync(
    join(solution, 'sub/tsconfig.json'),
    '{"compilerOptions":{"strict":true,"composite":true},"include":["src"]}\n',
  )
  assertReference(
    'Bun-only failure is reported as a divergence',
    1,
    'DIVERGENCE packages/x/tsconfig.json: tsc exit 0, bun check exit 1\nerror TS2322\n1 failed, 1 divergence(s)',
    clean,
  )

  const extra = join(tree, 'extensions/extra')
  seedError(extra)
  writeWorkspaceManifest(extra)
  writeRootManifest(tree, ['packages/*', 'extensions/*'], tooling)
  assertReference(
    'declared workspace outside apps and packages is checked',
    1,
    'extensions/extra/src/index.ts(1,14): error TS2322\n3 project(s); tsc \n3 failed, 0 divergence(s)',
    tree,
  )

  writeRootManifest(tree, ['packages/*'], `${tooling} || true`)
  assertReference(
    'unmappable script fails instead of dropping projects',
    2,
    'package.json scripts.typecheck:tooling: cannot map command to a tsc project',
    tree,
  )

  writeRootManifest(tree, null, tooling)
  assertReference(
    'invalid workspace declaration fails closed',
    2,
    'package.json workspaces must be an array of strings',
    tree,
  )
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
await suite.finish()
