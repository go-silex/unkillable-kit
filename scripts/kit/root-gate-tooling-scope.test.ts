import assert from 'node:assert/strict'
import { type SpawnSyncReturns, spawnSync } from 'node:child_process'
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { OMISSION_FILE } from './lib/kit-apps'
import { productCompatToolingTasks, toolingShardCount } from './lib/tooling-shards.ts'
import { gateFlags, recipeTasks, rootGateLaunch } from './root-gate-recipe'
import { resolveToolingScope } from './root-gate-tooling-scope'

const repoRoot = join(import.meta.dirname, '../..')
const marker = 'config/product/inheritance.json'
const exceptionsPath = 'config/product/zero-edit-exceptions.json'
const lock = '{"lockfileVersion":1,"workspaces":{"":{}},"packages":{}}\n'
const pin = (sha: string) => `${JSON.stringify({ upstreamCommit: sha })}\n`
const zones = `${JSON.stringify({
  version: 1,
  protected_prefixes: ['apps/example-api/', 'packages/', 'scripts/kit/', 'config/kit/'],
  protected_files: ['package.json', 'biome.json', 'knip.ts', 'turbo.jsonc', 'bunfig.toml'],
  kit_origin_allowlist: ['go-silex/unkillable-kit'],
  omittable_apps: ['example-api'],
  exceptions_file: exceptionsPath,
})}\n`

const extraKitTasks = ['kit:only-a', 'kit:only-b', 'kit:only-c', 'kit:only-d']
const fixtureTasks = [...productCompatToolingTasks, ...extraKitTasks]

function runGit(cwd: string, env: NodeJS.ProcessEnv, ...args: string[]) {
  const res = spawnSync('git', args, { cwd, env, encoding: 'utf8' })
  assert.equal(res.status, 0, res.stderr)
  return res.stdout.trim()
}

function writeEntry(root: string, path: string, content: string | { link: string }) {
  const target = join(root, path)
  mkdirSync(dirname(target), { recursive: true })
  if (typeof content === 'string') writeFileSync(target, content)
  else symlinkSync(content.link, target)
}

function buildFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'tooling-scope-'))
  const env: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter(
      ([k]) => !/^(GIT_|GITHUB_|COVERAGE_|TURBO_|BUN_OPTIONS)/.test(k),
    ),
  )
  Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Scope Fixture',
    GIT_AUTHOR_EMAIL: 'scope@example.invalid',
    GIT_COMMITTER_NAME: 'Scope Fixture',
    GIT_COMMITTER_EMAIL: 'scope@example.invalid',
    GITHUB_ACTIONS: 'true',
    GITHUB_REPOSITORY: 'example/product-scope-fixture',
    GITHUB_RUN_ID: '777',
    GITHUB_RUN_ATTEMPT: '1',
  })
  const git = (...args: string[]) => runGit(dir, env, ...args)
  const put = (path: string, content: string | { link: string }) => writeEntry(dir, path, content)

  git('init', '-q')
  const scripts: Record<string, string> = {
    'validate:tooling': `${rootGateLaunch} ${fixtureTasks.join(' ')}`,
  }
  for (const task of fixtureTasks) scripts[task] = 'bun -e "process.exit(0)"'
  put(
    'package.json',
    JSON.stringify({ workspaces: ['apps/*', 'packages/*'], trustedDependencies: [], scripts }),
  )
  put('config/kit/zero-edit-zones.json', zones)
  put('bun.lock', lock)
  for (const cfg of ['bunfig.gates.toml', 'lock-policy.json'])
    put(`config/kit/${cfg}`, readFileSync(join(repoRoot, 'config/kit', cfg), 'utf8'))
  put('apps/example-api/package.json', '{"name":"@kit/example-api"}\n')
  put('apps/scope-fixture-web/package.json', '{"name":"@product/scope-fixture-web"}\n')
  mkdirSync(join(dir, 'scripts/kit'), { recursive: true })
  for (const name of readdirSync(import.meta.dirname)) {
    if (
      /^(?:root-gate(?:-.+)?|resolve-tree-identity|check-lock-provenance|check-release-age-excludes)\.ts$/.test(
        name,
      ) &&
      !name.endsWith('.test.ts')
    )
      copyFileSync(join(import.meta.dirname, name), join(dir, 'scripts/kit', name))
  }
  for (const sub of ['lib', 'lock-provenance'])
    cpSync(join(import.meta.dirname, sub), join(dir, 'scripts/kit', sub), { recursive: true })
  git('add', '--all')
  git('commit', '-qm', 'inherited Kit')
  const inherited = git('rev-parse', 'HEAD')
  put(marker, pin(inherited))
  git('add', '--all')
  git('commit', '-qm', 'base')
  const base = git('rev-parse', 'HEAD')
  const eventFile = join(dir, '.git/pr-event.json')

  function makePr(
    changes: [string, string | { link: string }][],
    mainChanges?: [string, string | { link: string }][],
    removals: string[] = [],
  ) {
    git('checkout', '-q', '--detach', base)
    let baseParent = base
    if (mainChanges) {
      for (const [p, c] of mainChanges) put(p, c)
      git('add', '--all')
      git('commit', '-qm', 'advance main')
      baseParent = git('rev-parse', 'HEAD')
    }
    git('checkout', '-q', '--detach', base)
    for (const [p, c] of changes) put(p, c)
    for (const p of removals) rmSync(join(dir, p), { recursive: true, force: true })
    git('add', '--all')
    git('commit', '-qm', 'pr change', '--allow-empty')
    const head = git('rev-parse', 'HEAD')
    git('checkout', '-q', '--detach', baseParent)
    git('merge', '--no-ff', '--no-edit', head)
    const checkout = git('rev-parse', 'HEAD')
    writeFileSync(
      eventFile,
      JSON.stringify({ pull_request: { base: { sha: base }, head: { sha: head } } }),
    )
    return {
      ...env,
      GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_EVENT_PATH: eventFile,
      GITHUB_SHA: checkout,
    }
  }

  function runGate(runEnv: NodeJS.ProcessEnv, ...args: string[]) {
    return spawnSync(process.execPath, [...gateFlags, 'run', 'validate:tooling', '--', ...args], {
      cwd: dir,
      env: runEnv,
      encoding: 'utf8',
    })
  }

  return { dir, env, makePr, runGate }
}

function assertPlanScope(
  runGate: (e: NodeJS.ProcessEnv, ...a: string[]) => SpawnSyncReturns<string>,
  runEnv: NodeJS.ProcessEnv,
  expectedScope: 'full' | 'product-compat',
  label: string,
) {
  const res = runGate(runEnv, '--plan')
  assert.equal(res.status, 0, `${label}: ${res.stderr}`)
  const plan = JSON.parse(res.stdout)
  assert.equal(plan.toolingScope, expectedScope, `${label}: scope`)
  const expectedCount = toolingShardCount('product', expectedScope)
  assert.equal(plan.toolingShards.length, expectedCount, `${label}: shard count`)
  assert.deepEqual(
    plan.toolingTasks,
    expectedScope === 'product-compat' ? [...productCompatToolingTasks] : fixtureTasks,
    `${label}: tasks`,
  )
}

function testToolingScopeCases() {
  assert.throws(() => toolingShardCount('kit', 'product-compat'), /Kit mode only supports full/)
  const { dir, env, makePr, runGate } = buildFixture()
  try {
    // 1. Product PR touching bun.lock + Product App manifest -> product-compat (2 shards, 16 tasks)
    const compatEnv = makePr([
      ['bun.lock', `${lock}\n`],
      [
        'apps/scope-fixture-web/package.json',
        '{"name":"@product/scope-fixture-web","scripts":{"typecheck":"tsc"}}\n',
      ],
    ])
    assertPlanScope(runGate, compatEnv, 'product-compat', 'bun.lock + product app manifest')

    // End-to-end 2-shard execution and join in product-compat mode
    const receipts = join(dir, '.git/compat-receipts')
    mkdirSync(receipts)
    for (const index of [1, 2]) {
      const shardDir = join(receipts, `tooling-777-1-${index}`)
      mkdirSync(shardDir)
      const shard = runGate(
        compatEnv,
        '--ci-tooling-shard',
        `${index}/2`,
        '--receipt',
        join(shardDir, `tooling-${index}.json`),
      )
      assert.equal(shard.status, 0, `compat shard ${index}: ${shard.stderr}`)
    }
    const joined = runGate(
      compatEnv,
      '--ci-tooling-join',
      receipts,
      '--producers-result',
      'success',
    )
    assert.equal(joined.status, 0, `compat join: ${joined.stderr}`)
    assert.match(joined.stdout, /product-compat/)

    // 2. Coverage config + Dependabot edit -> product-compat
    assertPlanScope(
      runGate,
      makePr([
        ['config/product/coverage-order.txt', 'apps/scope-fixture-web\n'],
        ['.github/dependabot.yml', 'version: 2\n'],
      ]),
      'product-compat',
      'coverage-order + dependabot',
    )

    // 3. baseAdvanced after another ordinary Product PR -> product-compat
    assertPlanScope(
      runGate,
      makePr(
        [['apps/scope-fixture-web/src/a.ts', 'export const a = 1\n']],
        [['bun.lock', `${lock}\n`]],
      ),
      'product-compat',
      'baseAdvanced ordinary product change',
    )

    // 4. Active biome.json zero-edit exception -> product-compat
    const validBiomeException = `${JSON.stringify({ version: 1, exceptions: [{ path: 'biome.json' }] })}\n`
    assertPlanScope(
      runGate,
      makePr(
        [['apps/scope-fixture-web/src/b.ts', 'export const b = 1\n']],
        [[exceptionsPath, validBiomeException]],
      ),
      'full',
      'PR whose base..checkout modifies zero-edit-exceptions.json stays full',
    )

    // 5. baseAdvanced where main merged a Kit upgrade -> full (4 shards) + anti-downgrade refusal
    const upgradeEnv = makePr(
      [['apps/scope-fixture-web/src/c.ts', 'export const c = 1\n']],
      [[marker, pin('b'.repeat(40))]],
    )
    assertPlanScope(runGate, upgradeEnv, 'full', 'baseAdvanced Kit upgrade')
    const downgradeShard = runGate(
      upgradeEnv,
      '--ci-tooling-shard',
      '1/2',
      '--receipt',
      join(dir, '.git/bad.json'),
    )
    assert.notEqual(downgradeShard.status, 0, 'full-bar PR must refuse 2-shard compat execution')
    const downgradeJoin = runGate(
      upgradeEnv,
      '--ci-tooling-join',
      receipts,
      '--producers-result',
      'success',
    )
    assert.notEqual(downgradeJoin.status, 0, 'full-bar PR must refuse 2-shard compat receipts')

    // 6. Direct Kit upgrade, omission file, symlink, Kit path, empty diff, non-PR -> full
    assertPlanScope(runGate, makePr([[marker, pin('c'.repeat(40))]]), 'full', 'direct Kit upgrade')
    assertPlanScope(
      runGate,
      makePr([[OMISSION_FILE, '{"version":1,"apps":["example-api"]}\n']], undefined, [
        'apps/example-api',
      ]),
      'full',
      'omission file',
    )
    assertPlanScope(
      runGate,
      makePr([['apps/scope-fixture-web/link', { link: 'package.json' }]]),
      'full',
      'symlink in PR',
    )
    assertPlanScope(
      runGate,
      makePr([['scripts/kit/touched.ts', '// x\n']]),
      'full',
      'Kit script touched',
    )
    assertPlanScope(runGate, makePr([]), 'full', 'empty PR diff')
    assertPlanScope(
      runGate,
      { ...env, GITHUB_EVENT_NAME: 'push', GITHUB_SHA: runGit(dir, env, 'rev-parse', 'HEAD') },
      'full',
      'Product push (outer-proof shape)',
    )
    assertPlanScope(runGate, { ...env, GITHUB_ACTIONS: '' }, 'full', 'outside hosted CI')

    // 7. Pre-existing zero-edit exception: biome.json allows compat; scripts/kit/* or corrupt forces full
    const checkPreExistingException = (
      content: string,
      expected: 'full' | 'product-compat',
      label: string,
    ) => {
      const sub = mkdtempSync(join(tmpdir(), 'tooling-scope-exc-'))
      try {
        cpSync(dir, sub, { recursive: true })
        rmSync(join(sub, '.git'), { recursive: true, force: true })
        runGit(sub, env, 'init', '-q')
        writeEntry(sub, exceptionsPath, content)
        runGit(sub, env, 'add', '--all')
        runGit(sub, env, 'commit', '-qm', 'base with exception')
        const b = runGit(sub, env, 'rev-parse', 'HEAD')
        writeEntry(sub, 'apps/scope-fixture-web/src/d.ts', 'export const d = 1\n')
        runGit(sub, env, 'add', '--all')
        runGit(sub, env, 'commit', '-qm', 'pr')
        const h = runGit(sub, env, 'rev-parse', 'HEAD')
        runGit(sub, env, 'checkout', '-q', '--detach', b)
        runGit(sub, env, 'merge', '--no-ff', '--no-edit', h)
        const c = runGit(sub, env, 'rev-parse', 'HEAD')
        const ev = join(sub, '.git/ev.json')
        writeFileSync(ev, JSON.stringify({ pull_request: { base: { sha: b }, head: { sha: h } } }))
        const prev = { ...process.env }
        Object.assign(process.env, {
          GITHUB_ACTIONS: 'true',
          GITHUB_EVENT_NAME: 'pull_request',
          GITHUB_EVENT_PATH: ev,
          GITHUB_SHA: c,
        })
        try {
          assert.equal(resolveToolingScope(sub, 'product', fixtureTasks).scope, expected, label)
        } finally {
          for (const k of [
            'GITHUB_ACTIONS',
            'GITHUB_EVENT_NAME',
            'GITHUB_EVENT_PATH',
            'GITHUB_SHA',
          ]) {
            if (prev[k] === undefined) delete process.env[k]
            else process.env[k] = prev[k]
          }
        }
      } finally {
        rmSync(sub, { recursive: true, force: true })
      }
    }
    checkPreExistingException(
      validBiomeException,
      'product-compat',
      'pre-existing biome.json exception',
    )
    checkPreExistingException(
      `${JSON.stringify({ version: 1, exceptions: [{ path: 'scripts/kit/root-gate.ts' }] })}\n`,
      'full',
      'pre-existing scripts/kit exception',
    )
    checkPreExistingException('{not valid json', 'full', 'corrupt exceptions file')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function testCompatStaticIndependence() {
  const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as {
    scripts: Record<string, string>
  }
  const full = recipeTasks(pkg.scripts['validate:tooling'])
  const compatSet = new Set(productCompatToolingTasks)
  assert.equal(
    compatSet.size,
    productCompatToolingTasks.length,
    'duplicate productCompatToolingTasks',
  )
  for (const task of productCompatToolingTasks)
    assert.ok(full.includes(task), `productCompatToolingTasks names missing task: ${task}`)
  for (const task of full) {
    if (task.startsWith('test:root-gate-better-auth:'))
      assert.ok(compatSet.has(task), `ADR-0027 requires ${task} in productCompatToolingTasks`)
  }
  // Every validate:tooling script outside productCompatToolingTasks must not read live bun.lock,
  // biome.json, knip.ts, turbo.jsonc or .github/dependabot.yml from the repository root.
  const liveRead =
    /(?:kitRoot|ROOT|repo)\s*,\s*['"](?:bun\.lock|biome\.json|knip\.ts|turbo\.jsonc|\.github\/dependabot\.yml)['"]/
  for (const task of full) {
    if (compatSet.has(task)) continue
    for (const [rel] of (pkg.scripts[task] ?? '').matchAll(/scripts\/kit\/[A-Za-z0-9_./-]+\.ts/g)) {
      if (rel.includes('hermetic-git-preload')) continue
      const text = readFileSync(join(repoRoot, rel), 'utf8')
      assert.doesNotMatch(
        text,
        liveRead,
        `${task} (${rel}) reads live Product/root config outside compat list`,
      )
    }
  }
}

testToolingScopeCases()
testCompatStaticIndependence()
console.log('root-gate-tooling-scope.test: OK')
