import assert from 'node:assert/strict'
import { type SpawnSyncReturns, spawnSync } from 'node:child_process'
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { OMISSION_FILE } from './lib/kit-apps'
import {
  productCompatToolConfigFiles,
  productCompatToolingTasks,
  toolingShardCount,
} from './lib/tooling-shards.ts'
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
  put('biome.json', '{}\n')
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

  return { dir, base, eventFile, env, git, put, makePr, runGate }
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

function withEnv<T>(overrides: Record<string, string | undefined>, fn: () => T): T {
  const prev: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(overrides)) {
    prev[k] = process.env[k]
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  try {
    return fn()
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

function testUnverifiableContextFallbacks(
  fixture: ReturnType<typeof buildFixture>,
  compatEnv: NodeJS.ProcessEnv,
) {
  const { dir, base, eventFile, env, git, put, runGate } = fixture

  // Missing, malformed, and mismatched PR context must return full (never abort).
  assertPlanScope(
    runGate,
    { ...compatEnv, GITHUB_EVENT_PATH: join(dir, '.git/does-not-exist.json') },
    'full',
    'missing GITHUB_EVENT_PATH falls back to full',
  )
  const badEvent = join(dir, '.git/bad-event.json')
  writeFileSync(badEvent, '{not json')
  assertPlanScope(
    runGate,
    { ...compatEnv, GITHUB_EVENT_PATH: badEvent },
    'full',
    'malformed event payload falls back to full',
  )
  assertPlanScope(
    runGate,
    { ...compatEnv, GITHUB_SHA: '0'.repeat(40) },
    'full',
    'checkout SHA mismatch falls back to full',
  )

  // Non-merge PR commit falls back to full.
  git('checkout', '-q', '--detach', base)
  put('apps/scope-fixture-web/src/non-merge.ts', 'export const nm = 1\n')
  git('add', '--all')
  git('commit', '-qm', 'single parent commit')
  const singleSha = git('rev-parse', 'HEAD')
  writeFileSync(
    eventFile,
    JSON.stringify({ pull_request: { base: { sha: base }, head: { sha: singleSha } } }),
  )
  assertPlanScope(
    runGate,
    {
      ...env,
      GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_EVENT_PATH: eventFile,
      GITHUB_SHA: singleSha,
    },
    'full',
    'non-merge PR checkout falls back to full',
  )

  // Octopus merge commit (3 parents) falls back to full.
  git('checkout', '-q', '--detach', base)
  put('apps/scope-fixture-web/src/oct1.ts', 'export const o1 = 1\n')
  git('add', '--all')
  git('commit', '-qm', 'oct1')
  const p2 = git('rev-parse', 'HEAD')
  git('checkout', '-q', '--detach', base)
  put('apps/scope-fixture-web/src/oct2.ts', 'export const o2 = 2\n')
  git('add', '--all')
  git('commit', '-qm', 'oct2')
  const p3 = git('rev-parse', 'HEAD')
  git('checkout', '-q', '--detach', base)
  git('merge', '--no-ff', '--no-edit', p2, p3)
  const octSha = git('rev-parse', 'HEAD')
  writeFileSync(
    eventFile,
    JSON.stringify({ pull_request: { base: { sha: base }, head: { sha: p2 } } }),
  )
  assertPlanScope(
    runGate,
    { ...env, GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: eventFile, GITHUB_SHA: octSha },
    'full',
    'octopus merge falls back to full',
  )

  // Non-git Product directory (hosted test:bar-ssot fixture shape) falls back to full cleanly.
  const nonGit = mkdtempSync(join(tmpdir(), 'tooling-scope-nongit-'))
  try {
    writeEntry(nonGit, 'config/kit/zero-edit-zones.json', zones)
    const resolved = withEnv(
      {
        GITHUB_ACTIONS: 'true',
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_EVENT_PATH: eventFile,
        GITHUB_SHA: octSha,
      },
      () => resolveToolingScope(nonGit, 'product', fixtureTasks),
    )
    assert.equal(resolved.scope, 'full', 'non-git hosted PR fixture must fall back to full')
    assert.equal(resolved.count, 4)
  } finally {
    rmSync(nonGit, { recursive: true, force: true })
  }
}

function testPreExistingExceptions(dir: string, env: NodeJS.ProcessEnv) {
  const check = (
    content: string,
    prChanges: [string, string][],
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
      for (const [p, c] of prChanges) writeEntry(sub, p, c)
      runGit(sub, env, 'add', '--all')
      runGit(sub, env, 'commit', '-qm', 'pr')
      const h = runGit(sub, env, 'rev-parse', 'HEAD')
      runGit(sub, env, 'checkout', '-q', '--detach', b)
      runGit(sub, env, 'merge', '--no-ff', '--no-edit', h)
      const c = runGit(sub, env, 'rev-parse', 'HEAD')
      const ev = join(sub, '.git/ev.json')
      writeFileSync(ev, JSON.stringify({ pull_request: { base: { sha: b }, head: { sha: h } } }))
      const resolved = withEnv(
        {
          GITHUB_ACTIONS: 'true',
          GITHUB_EVENT_NAME: 'pull_request',
          GITHUB_EVENT_PATH: ev,
          GITHUB_SHA: c,
        },
        () => resolveToolingScope(sub, 'product', fixtureTasks),
      )
      assert.equal(resolved.scope, expected, label)
    } finally {
      rmSync(sub, { recursive: true, force: true })
    }
  }

  const validBiomeException = `${JSON.stringify({ version: 1, exceptions: [{ path: 'biome.json' }] })}\n`
  check(
    validBiomeException,
    [['apps/scope-fixture-web/src/d.ts', 'export const d = 1\n']],
    'product-compat',
    'pre-existing biome.json exception on Product code PR',
  )
  check(
    validBiomeException,
    [['biome.json', '{"linter":{"enabled":true}}\n']],
    'product-compat',
    'authorized edit to biome.json under active zero-edit exception',
  )
  check(
    `${JSON.stringify({ version: 1, exceptions: [{ path: 'scripts/kit/root-gate.ts' }] })}\n`,
    [['apps/scope-fixture-web/src/d.ts', 'export const d = 1\n']],
    'full',
    'pre-existing scripts/kit exception forces full',
  )
  check(
    '{not valid json',
    [['apps/scope-fixture-web/src/d.ts', 'export const d = 1\n']],
    'full',
    'corrupt exceptions file forces full',
  )
}

function testAdvancedBaseDeletionFallback(fixture: ReturnType<typeof buildFixture>) {
  const { dir, base, eventFile, env, git, put, runGate } = fixture
  // Advanced first parent adds zero-edit-exceptions.json; merge checkout deletes it so
  // event.base..HEAD shows only the Product App edit while HEAD^1..HEAD shows the removal.
  git('checkout', '-q', '--detach', base)
  put(exceptionsPath, '{"version":1,"exceptions":[]}\n')
  git('add', '--all')
  git('commit', '-qm', 'main adds zero-edit-exceptions')
  const baseParent = git('rev-parse', 'HEAD')

  git('checkout', '-q', '--detach', base)
  put('apps/scope-fixture-web/src/adv.ts', 'export const adv = 1\n')
  git('add', '--all')
  git('commit', '-qm', 'pr edits product app only')
  const head = git('rev-parse', 'HEAD')

  git('checkout', '-q', '--detach', baseParent)
  git('merge', '--no-ff', '--no-commit', head)
  rmSync(join(dir, exceptionsPath))
  git('add', '--all')
  git('commit', '-qm', 'merge dropping exceptions file')
  const checkout = git('rev-parse', 'HEAD')
  writeFileSync(
    eventFile,
    JSON.stringify({ pull_request: { base: { sha: base }, head: { sha: head } } }),
  )
  assertPlanScope(
    runGate,
    {
      ...env,
      GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_EVENT_PATH: eventFile,
      GITHUB_SHA: checkout,
    },
    'full',
    'advanced-base merge removing zero-edit-exceptions.json must select full',
  )
}

function testToolingScopeCases() {
  assert.throws(() => toolingShardCount('kit', 'product-compat'), /Kit mode only supports full/)
  const fixture = buildFixture()
  const { dir, env, makePr, runGate } = fixture
  try {
    // 1. Eligible Product PR (app source, Product docs/scripts/workflow) -> product-compat (2 shards)
    const compatEnv = makePr([
      ['apps/scope-fixture-web/src/a.ts', 'export const a = 1\n'],
      ['docs/product/guide.md', '# Guide\n'],
      ['scripts/product/helper.ts', 'export const ok = true\n'],
      ['.github/workflows/product-deploy.yml', 'name: Product\n'],
    ])
    assertPlanScope(runGate, compatEnv, 'product-compat', 'eligible product-owned non-manifest PR')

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

    // 2. baseAdvanced after another eligible Product code PR -> product-compat
    assertPlanScope(
      runGate,
      makePr(
        [['apps/scope-fixture-web/src/a.ts', 'export const a = 2\n']],
        [['apps/scope-fixture-web/src/other.ts', 'export const other = 1\n']],
      ),
      'product-compat',
      'baseAdvanced eligible product change',
    )

    // 3. Live inputs of omitted self-tests MUST remain full (4 shards)
    const fullInputs: [string, string, string][] = [
      ['bun.lock', `${lock}\n`, 'bun.lock'],
      ['.github/dependabot.yml', 'version: 2\n', 'dependabot config'],
      ['config/product/coverage-order.txt', 'apps/scope-fixture-web\n', 'coverage-order'],
      [
        'config/product/coverage-partitions.txt',
        'apps/scope-fixture-web 2\n',
        'coverage-partitions',
      ],
      ['config/product/coverage-file-weights.json', '{}\n', 'coverage-file-weights'],
      [
        'config/product/lock-policy.json',
        '{"sources":[],"scopes":{},"trustedDependencies":[]}\n',
        'lock-policy',
      ],
      [
        'apps/scope-fixture-web/package.json',
        '{"name":"@product/scope-fixture-web","scripts":{"typecheck":"tsc"}}\n',
        'product app manifest',
      ],
      ['biome.json', '{"linter":{"enabled":true}}\n', 'unauthorized biome.json edit'],
    ]
    for (const [path, content, label] of fullInputs)
      assertPlanScope(runGate, makePr([[path, content]]), 'full', `${label} stays full`)

    // 4. baseAdvanced where main merged a Kit upgrade -> full + anti-downgrade refusal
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

    // 5. Advanced-base deletion of exceptions file, Kit upgrade, omission, symlink, Kit path, empty diff, non-PR -> full
    testAdvancedBaseDeletionFallback(fixture)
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

    // 6. Unverifiable PR context fallbacks and pre-existing zero-edit exceptions
    testUnverifiableContextFallbacks(fixture, compatEnv)
    testPreExistingExceptions(dir, env)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function isExistingFile(path: string): boolean {
  return existsSync(path) && statSync(path).isFile()
}

function resolveLocalKitImport(abs: string, spec: string): string | undefined {
  const base = resolve(dirname(abs), spec)
  const candidates = [base, `${base}.ts`, `${base}.mts`, `${base}.js`, join(base, 'index.ts')]
  const hit = candidates.find(isExistingFile)
  if (!hit) return undefined
  const next = relative(repoRoot, hit)
  return next.startsWith('scripts/kit/') ? next : undefined
}

function collectTransitiveKitFiles(entryRel: string): string[] {
  const seen = new Set<string>()
  const stack = [entryRel]
  while (stack.length) {
    const rel = stack.pop()!
    const abs = join(repoRoot, rel)
    if (seen.has(rel) || !isExistingFile(abs)) continue
    seen.add(rel)
    const text = readFileSync(abs, 'utf8')
    for (const [, spec] of text.matchAll(/(?:from|import|require\()\s*['"](\.[^'"]+)['"]/g)) {
      const next = resolveLocalKitImport(abs, spec)
      if (next) stack.push(next)
    }
    for (const [scriptRef] of text.matchAll(/scripts\/kit\/[A-Za-z0-9_./-]+\.ts/g))
      stack.push(scriptRef)
  }
  return [...seen]
}

function taskKitFiles(scripts: Record<string, string>, task: string): string[] {
  const entries = [...(scripts[task] ?? '').matchAll(/scripts\/kit\/[A-Za-z0-9_./-]+\.ts/g)]
    .map(([m]) => m)
    .filter((rel) => !rel.includes('hermetic-git-preload'))
  return [...new Set(entries.flatMap(collectTransitiveKitFiles))]
}

function isKitTestFile(rel: string): boolean {
  const name = rel.split('/').pop() ?? ''
  return name.includes('.test.') || name.startsWith('test-') || name.startsWith('dogfood-')
}

function assertOmittedTaskIndependent(
  scripts: Record<string, string>,
  task: string,
  compatCfgRe: RegExp,
) {
  for (const rel of taskKitFiles(scripts, task)) {
    if (!isKitTestFile(rel)) continue
    assert.doesNotMatch(
      readFileSync(join(repoRoot, rel), 'utf8'),
      compatCfgRe,
      `${task} (${rel}) reads live compat root config outside productCompatToolingTasks`,
    )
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
  for (const task of full.filter((t) => t.startsWith('test:root-gate-better-auth:')))
    assert.ok(compatSet.has(task), `ADR-0027 requires ${task} in productCompatToolingTasks`)

  const compatSources = productCompatToolingTasks
    .flatMap((task) => taskKitFiles(pkg.scripts, task))
    .map((rel) => readFileSync(join(repoRoot, rel), 'utf8'))
    .join('\n')
  for (const cfg of productCompatToolConfigFiles) {
    assert.ok(
      compatSources.includes(cfg),
      `compat root config ${cfg} must be covered by productCompatToolingTasks`,
    )
  }

  const rootVar = /(?:kitRoot|ROOT|root|repo|REPO_ROOT|process\.cwd\(\))/
  const compatCfgRe = new RegExp(
    `(?:join|resolve)\\([^)]*${rootVar.source}[^)]*['"](?:${productCompatToolConfigFiles.map((f) => f.replace('.', '\\.')).join('|')})['"]`,
  )
  for (const task of full.filter((t) => !compatSet.has(t)))
    assertOmittedTaskIndependent(pkg.scripts, task, compatCfgRe)
}

testToolingScopeCases()
testCompatStaticIndependence()
console.log('root-gate-tooling-scope.test: OK')
