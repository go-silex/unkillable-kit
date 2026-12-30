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
import { OMISSION_FILE, ZONES_FILE } from './lib/kit-apps'
import { kitOnly, productManifest } from './lib/kit-only'
import { type ToolingScope, toolingShardCount } from './lib/tooling-shards.ts'
import { productProbeBatches } from './root-gate-product-contract'
import {
  productCompatToolConfigFiles,
  productCompatToolingTasks,
  productContractToolingTasks,
  productPushToolingTasks,
} from './root-gate-product-probes'
import { gateFlags, recipeTasks, rootGateLaunch } from './root-gate-recipe'
import { resolveToolingScope } from './root-gate-tooling-scope'

const repoRoot = join(import.meta.dirname, '../..')
// Construct synthetic Product fixture paths via segments so select-tooling.ts testReferences
// never sees literal Product-path substrings in this test source.
const p = (...parts: string[]) => parts.join('/')
const fixtureApp = p('apps', 'scope-fixture-web')
const fixtureAppManifest = p(fixtureApp, 'package.json')
const marker = p('config', 'product', 'inheritance.json')
const exceptionsPath = p('config', 'product', 'zero-edit-exceptions.json')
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
const fixtureTasks = [...productContractToolingTasks, ...extraKitTasks]
const scopeTasks = {
  full: fixtureTasks,
  'product-contract': [...productContractToolingTasks],
  'product-compat': [...productCompatToolingTasks],
}

function makeExceptionEntry(path: string) {
  return {
    path,
    reason: 'Product-specific rule override documented for this workspace',
    owner: '@team-product',
    expires: '2027-06-01',
    ticket: 'example/product#42',
    alternatives_considered: ['Use per-app override configuration'],
    why_not_alternative: 'Root tool configuration requires repository-level entry here',
  }
}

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
  put(
    fixtureAppManifest,
    '{"name":"@product/scope-fixture-web","scripts":{"typecheck":"tsc","test:coverage":"vitest"}}\n',
  )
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

  /** Writes the hosted pull_request payload and returns the environment that names it. */
  function prEnv(baseSha: string, headSha: string, checkout: string) {
    writeFileSync(
      eventFile,
      JSON.stringify({ pull_request: { base: { sha: baseSha }, head: { sha: headSha } } }),
    )
    return {
      ...env,
      GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_EVENT_PATH: eventFile,
      GITHUB_SHA: checkout,
    }
  }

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
    return prEnv(base, head, git('rev-parse', 'HEAD'))
  }

  function runGate(runEnv: NodeJS.ProcessEnv, ...args: string[]) {
    return spawnSync(process.execPath, [...gateFlags, 'run', 'validate:tooling', '--', ...args], {
      cwd: dir,
      env: runEnv,
      encoding: 'utf8',
    })
  }

  return { dir, base, eventFile, env, git, put, prEnv, makePr, runGate }
}

function assertPlanScope(
  runGate: (e: NodeJS.ProcessEnv, ...a: string[]) => SpawnSyncReturns<string>,
  runEnv: NodeJS.ProcessEnv,
  expectedScope: ToolingScope,
  label: string,
) {
  const res = runGate(runEnv, '--plan')
  assert.equal(res.status, 0, `${label}: ${res.stderr}`)
  const plan = JSON.parse(res.stdout)
  assertSelection(
    plan.toolingScope,
    plan.toolingShards.length,
    plan.toolingTasks,
    expectedScope,
    label,
  )
}

function assertSelection(
  scope: ToolingScope,
  shards: number,
  tasks: string[],
  expectedScope: ToolingScope,
  label: string,
) {
  assert.equal(scope, expectedScope, `${label}: scope`)
  assert.equal(shards, toolingShardCount('product', expectedScope), `${label}: shard count`)
  assert.deepEqual(tasks, scopeTasks[expectedScope], `${label}: tasks`)
}

/**
 * The selection behind the gate's `--plan`, from the resolver it calls, without starting it. Every
 * GITHUB_ variable comes from `runEnv`, so a hosted test run cannot leak its own event.
 */
function resolveAs(root: string, runEnv: NodeJS.ProcessEnv) {
  const names = Object.keys({ ...process.env, ...runEnv }).filter((k) => k.startsWith('GITHUB_'))
  return withEnv(Object.fromEntries(names.map((name) => [name, runEnv[name]])), () =>
    resolveToolingScope(root, 'product', fixtureTasks),
  )
}

/** Case matrix only: `assertPlanScope` keeps the real gate witnesses. */
function assertScope(
  root: string,
  runEnv: NodeJS.ProcessEnv,
  expectedScope: ToolingScope,
  label: string,
) {
  const plan = resolveAs(root, runEnv)
  assertSelection(plan.scope, plan.batches.length, plan.tasks, expectedScope, label)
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

function runShards(
  runGate: ReturnType<typeof buildFixture>['runGate'],
  runEnv: NodeJS.ProcessEnv,
  receipts: string,
) {
  mkdirSync(receipts)
  for (const index of [1, 2]) {
    const folder = join(receipts, `tooling-777-1-${index}`)
    mkdirSync(folder)
    const receipt = join(folder, `tooling-${index}.json`)
    const shard = runGate(runEnv, '--ci-tooling-shard', `${index}/2`, '--receipt', receipt)
    assert.equal(shard.status, 0, `shard ${index}: ${shard.stderr}`)
  }
}

/** Both scopes use two shards: the exact task list of each receipt must tell them apart. */
function testSameCheckoutScopeRefusal(
  dir: string,
  runGate: ReturnType<typeof buildFixture>['runGate'],
  compatEnv: NodeJS.ProcessEnv,
  compatReceipts: string,
) {
  const contractEnv = { ...compatEnv, GITHUB_EVENT_NAME: 'workflow_dispatch' }
  const joinScope = (runEnv: NodeJS.ProcessEnv, receipts: string) =>
    runGate(runEnv, '--ci-tooling-join', receipts, '--producers-result', 'success')
  const refuse = (runEnv: NodeJS.ProcessEnv, receipts: string, reason: RegExp, label: string) => {
    const result = joinScope(runEnv, receipts)
    assert.notEqual(result.status, 0, label)
    assert.match(result.stderr, reason, label)
  }
  const contractReceipts = join(dir, '.git/contract-receipts')
  runShards(runGate, contractEnv, contractReceipts)
  const joined = joinScope(contractEnv, contractReceipts)
  assert.equal(joined.status, 0, joined.stderr)
  assert.match(joined.stdout, /\(product-contract\)/)

  const inventory = /tooling receipt task inventory mismatch/
  refuse(contractEnv, compatReceipts, inventory, 'compat receipts must not satisfy the contract')
  refuse(compatEnv, contractReceipts, inventory, 'contract receipts belong to another scope')
  // Another event of the same checkout keeps the whole recipe and its four shards.
  const undeclared = { ...compatEnv, GITHUB_EVENT_NAME: 'push' }
  refuse(undeclared, contractReceipts, /tooling receipt inventory mismatch/, 'whole recipe')

  // Losing or failing either delivery suite refuses the join.
  for (const suite of ['test:merge-gate', 'test:dependabot-alert-slack']) {
    const paths = [1, 2].map((i) =>
      join(contractReceipts, `tooling-777-1-${i}`, `tooling-${i}.json`),
    )
    const path = paths.find((file) => JSON.parse(readFileSync(file, 'utf8')).tasks.includes(suite))
    assert.ok(path, `${suite} must run in the contract`)
    const text = readFileSync(path, 'utf8')
    const receipt = JSON.parse(text)
    const position = receipt.tasks.indexOf(suite)
    const failed = structuredClone(receipt)
    failed.results[position].exitCode = 1
    writeFileSync(path, JSON.stringify(failed))
    refuse(contractEnv, contractReceipts, /tooling receipt result mismatch/, `${suite} failed`)
    receipt.tasks.splice(position, 1)
    receipt.results.splice(position, 1)
    writeFileSync(path, JSON.stringify(receipt))
    refuse(contractEnv, contractReceipts, inventory, `${suite} missing`)
    writeFileSync(path, text)
  }
}

function testUnverifiableContextFallbacks(
  fixture: ReturnType<typeof buildFixture>,
  compatEnv: NodeJS.ProcessEnv,
) {
  const { dir, base, eventFile, git, put, prEnv } = fixture

  const badEvent = join(dir, '.git/bad-event.json')
  writeFileSync(badEvent, '{not json')
  assertScope(
    dir,
    { ...compatEnv, GITHUB_EVENT_PATH: badEvent },
    'product-contract',
    'malformed event payload falls back to product-contract',
  )
  assertScope(
    dir,
    { ...compatEnv, GITHUB_SHA: '0'.repeat(40) },
    'product-contract',
    'checkout SHA mismatch falls back to product-contract',
  )

  git('checkout', '-q', '--detach', base)
  put(p(fixtureApp, 'src', 'non-merge.ts'), 'export const nm = 1\n')
  git('add', '--all')
  git('commit', '-qm', 'single parent commit')
  const singleSha = git('rev-parse', 'HEAD')
  assertScope(
    dir,
    prEnv(base, singleSha, singleSha),
    'product-contract',
    'non-merge PR checkout falls back to product-contract',
  )

  git('checkout', '-q', '--detach', base)
  put(p(fixtureApp, 'src', 'oct1.ts'), 'export const o1 = 1\n')
  git('add', '--all')
  git('commit', '-qm', 'oct1')
  const p2 = git('rev-parse', 'HEAD')
  git('checkout', '-q', '--detach', base)
  put(p(fixtureApp, 'src', 'oct2.ts'), 'export const o2 = 2\n')
  git('add', '--all')
  git('commit', '-qm', 'oct2')
  const p3 = git('rev-parse', 'HEAD')
  git('checkout', '-q', '--detach', base)
  git('merge', '--no-ff', '--no-edit', p2, p3)
  const octSha = git('rev-parse', 'HEAD')
  assertScope(
    dir,
    prEnv(base, p2, octSha),
    'product-contract',
    'octopus merge falls back to product-contract',
  )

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
    assert.equal(
      resolved.scope,
      'product-contract',
      'non-git hosted PR fixture must fall back to product-contract',
    )
    assert.equal(resolved.count, 2)
  } finally {
    rmSync(nonGit, { recursive: true, force: true })
  }
}

/** A copy of the fixture tree in `sub`, in a new repository with nothing committed. */
function cloneFixture(dir: string, sub: string, env: NodeJS.ProcessEnv) {
  cpSync(dir, sub, { recursive: true })
  rmSync(join(sub, '.git'), { recursive: true, force: true })
  runGit(sub, env, 'init', '-q')
}

/** Resolves the scope of `checkout` as hosted CI does for the pull request from `base` to `head`. */
function resolvePr(sub: string, base: string, head: string, checkout: string) {
  const eventFile = join(sub, '.git/resolve-event.json')
  writeFileSync(
    eventFile,
    JSON.stringify({ pull_request: { base: { sha: base }, head: { sha: head } } }),
  )
  return resolveAs(sub, {
    GITHUB_ACTIONS: 'true',
    GITHUB_EVENT_NAME: 'pull_request',
    GITHUB_EVENT_PATH: eventFile,
    GITHUB_SHA: checkout,
  })
}

/**
 * Merges the pull request head, the current HEAD, into `base` and resolves the merge checkout.
 * `dirty` changes the working tree between the merge and the resolution.
 */
function resolveMergedPr(sub: string, env: NodeJS.ProcessEnv, base: string, dirty?: () => void) {
  const head = runGit(sub, env, 'rev-parse', 'HEAD')
  runGit(sub, env, 'checkout', '-q', '--detach', base)
  runGit(sub, env, 'merge', '--no-ff', '--no-edit', head)
  const checkout = runGit(sub, env, 'rev-parse', 'HEAD')
  dirty?.()
  return resolvePr(sub, base, head, checkout)
}

function testPreExistingExceptions(dir: string, env: NodeJS.ProcessEnv) {
  const check = (
    content: string,
    prChanges: [string, string][],
    expected: ToolingScope,
    label: string,
    baseChanges: [string, string][] = [],
  ) => {
    const sub = mkdtempSync(join(tmpdir(), 'tooling-scope-exc-'))
    try {
      cloneFixture(dir, sub, env)
      writeEntry(sub, exceptionsPath, content)
      for (const [p, c] of baseChanges) writeEntry(sub, p, c)
      runGit(sub, env, 'add', '--all')
      runGit(sub, env, 'commit', '-qm', 'base with exception')
      const b = runGit(sub, env, 'rev-parse', 'HEAD')
      for (const [p, c] of prChanges) writeEntry(sub, p, c)
      runGit(sub, env, 'add', '--all')
      runGit(sub, env, 'commit', '-qm', 'pr')
      assert.equal(resolveMergedPr(sub, env, b).scope, expected, label)
    } finally {
      rmSync(sub, { recursive: true, force: true })
    }
  }

  const carriedBiome = makeExceptionEntry('biome.json')
  const validBiomeDoc = `${JSON.stringify({ version: 1, exceptions: [carriedBiome] })}\n`
  const trailingCommaDoc = `{"version":1,"exceptions":[${JSON.stringify(carriedBiome)},]}\n`
  const duplicateBiomeDoc = `${JSON.stringify({
    version: 1,
    exceptions: [carriedBiome, carriedBiome],
  })}\n`

  const sampleChange: [string, string] = [p(fixtureApp, 'src', 'd.ts'), 'export const d = 1\n']
  check(
    validBiomeDoc,
    [sampleChange],
    'product-compat',
    'carried unchanged biome.json exception on Product code PR stays product-compat',
  )
  check(
    validBiomeDoc,
    [['biome.json', '{"linter":{"enabled":true}}\n']],
    'product-contract',
    'editing biome.json always retains product-contract even with carried exception',
  )
  check(
    trailingCommaDoc,
    [sampleChange],
    'product-contract',
    'trailing comma in zero-edit-exceptions.json fails strict JSON check to product-contract',
  )
  check(
    duplicateBiomeDoc,
    [sampleChange],
    'product-contract',
    'duplicate exception path forces product-contract',
  )
  check(
    `${JSON.stringify({
      version: 1,
      exceptions: [makeExceptionEntry('scripts/kit/root-gate.ts')],
    })}\n`,
    [sampleChange],
    'product-contract',
    'carried scripts/kit exception forces product-contract',
  )
  check(
    `${JSON.stringify({
      version: 1,
      exceptions: [carriedBiome, makeExceptionEntry('constructor')],
    })}\n`,
    [sampleChange],
    'product-contract',
    'an exception named after an inherited object key forces product-contract',
  )
}

function testCommittedPolicyIgnoresWorkingTree(dir: string, env: NodeJS.ProcessEnv) {
  const sub = mkdtempSync(join(tmpdir(), 'tooling-scope-wt-'))
  try {
    cloneFixture(dir, sub, env)
    runGit(sub, env, 'add', '--all')
    runGit(sub, env, 'commit', '-qm', 'base clean')
    const base = runGit(sub, env, 'rev-parse', 'HEAD')

    // Case A: clean committed PR + dirty working tree (out-of-scope exceptions + corrupt zones)
    writeEntry(sub, p(fixtureApp, 'src', 'wt-a.ts'), 'export const wtA = 1\n')
    runGit(sub, env, 'add', '--all')
    runGit(sub, env, 'commit', '-qm', 'pr clean product edit')
    const resolvedA = resolveMergedPr(sub, env, base, () => {
      writeEntry(
        sub,
        exceptionsPath,
        `${JSON.stringify({
          version: 1,
          exceptions: [makeExceptionEntry('scripts/kit/root-gate.ts')],
        })}\n`,
      )
      writeEntry(sub, 'config/kit/zero-edit-zones.json', '{corrupt working tree')
    })
    assert.equal(
      resolvedA.scope,
      'product-compat',
      'dirty working tree must not override clean committed pr.checkout policy',
    )

    // Case B: committed out-of-scope exception deleted from working tree still forces product-contract
    runGit(sub, env, 'checkout', '-q', '-f', '--detach', base)
    rmSync(join(sub, exceptionsPath), { force: true })
    writeEntry(
      sub,
      exceptionsPath,
      `${JSON.stringify({
        version: 1,
        exceptions: [makeExceptionEntry('scripts/kit/root-gate.ts')],
      })}\n`,
    )
    runGit(sub, env, 'add', '--all')
    runGit(sub, env, 'commit', '-qm', 'base with out-of-scope committed exception')
    const baseB = runGit(sub, env, 'rev-parse', 'HEAD')
    writeEntry(sub, p(fixtureApp, 'src', 'wt-b.ts'), 'export const wtB = 1\n')
    runGit(sub, env, 'add', '--all')
    runGit(sub, env, 'commit', '-qm', 'pr under committed out-of-scope exception')
    const resolvedB = resolveMergedPr(sub, env, baseB, () =>
      rmSync(join(sub, exceptionsPath), { force: true }),
    )
    assert.equal(
      resolvedB.scope,
      'product-contract',
      'deleting committed out-of-scope exception from working tree must still force product-contract',
    )

    // Case C: committed directory at exceptionsPath holding valid child JSON must force product-contract
    runGit(sub, env, 'checkout', '-q', '-f', '--detach', base)
    rmSync(join(sub, exceptionsPath), { recursive: true, force: true })
    writeEntry(sub, `${exceptionsPath}/valid.json`, '{"version":1,"exceptions":[]}\n')
    runGit(sub, env, 'add', '--all')
    runGit(sub, env, 'commit', '-qm', 'base with directory at exceptions path')
    const baseC = runGit(sub, env, 'rev-parse', 'HEAD')
    writeEntry(sub, p(fixtureApp, 'src', 'wt-c.ts'), 'export const wtC = 1\n')
    runGit(sub, env, 'add', '--all')
    runGit(sub, env, 'commit', '-qm', 'pr under directory exceptions path')
    const resolvedC = resolveMergedPr(sub, env, baseC)
    assert.equal(
      resolvedC.scope,
      'product-contract',
      'committed directory at exceptionsPath holding a valid child blob must force product-contract',
    )

    // Case D: committed invalid UTF-8 byte inside quoted metadata of exceptionsPath must force product-contract
    runGit(sub, env, 'checkout', '-q', '-f', '--detach', base)
    rmSync(join(sub, exceptionsPath), { recursive: true, force: true })
    mkdirSync(dirname(join(sub, exceptionsPath)), { recursive: true })
    writeFileSync(
      join(sub, exceptionsPath),
      Buffer.concat([
        Buffer.from('{"version":1,"exceptions":[{"path":"biome.json","reason":"bad '),
        Buffer.from([0xff]),
        Buffer.from(
          '","owner":"@team","expires":"2027-06-01","ticket":"example/product#1","alternatives_considered":["a"],"why_not_alternative":"b"}]}\n',
        ),
      ]),
    )
    runGit(sub, env, 'add', '--all')
    runGit(sub, env, 'commit', '-qm', 'base with invalid UTF-8 exceptions blob')
    const baseD = runGit(sub, env, 'rev-parse', 'HEAD')
    writeEntry(sub, p(fixtureApp, 'src', 'wt-d.ts'), 'export const wtD = 1\n')
    runGit(sub, env, 'add', '--all')
    runGit(sub, env, 'commit', '-qm', 'pr under invalid UTF-8 exceptions blob')
    const resolvedD = resolveMergedPr(sub, env, baseD)
    assert.equal(
      resolvedD.scope,
      'product-contract',
      'invalid UTF-8 byte in committed exceptions blob must force product-contract',
    )

    // Case E: unchanged App package.json containing invalid UTF-8 cannot authorize product-compat
    runGit(sub, env, 'checkout', '-q', '-f', '--detach', base)
    rmSync(join(sub, exceptionsPath), { recursive: true, force: true })
    writeFileSync(
      join(sub, fixtureAppManifest),
      Buffer.concat([
        Buffer.from('{"name":"@product/scope-fixture-web","note":"'),
        Buffer.from([0xff]),
        Buffer.from('"}\n'),
      ]),
    )
    runGit(sub, env, 'add', '--all')
    runGit(sub, env, 'commit', '-qm', 'base with invalid UTF-8 app manifest')
    const baseE = runGit(sub, env, 'rev-parse', 'HEAD')
    writeEntry(sub, p(fixtureApp, 'src', 'wt-e.ts'), 'export const wtE = 1\n')
    runGit(sub, env, 'add', '--all')
    runGit(sub, env, 'commit', '-qm', 'pr edits app source under invalid UTF-8 manifest')
    const resolvedE = resolveMergedPr(sub, env, baseE)
    assert.equal(
      resolvedE.scope,
      'product-contract',
      'unchanged invalid UTF-8 App manifest must not qualify as Product App ownership',
    )
  } finally {
    rmSync(sub, { recursive: true, force: true })
  }
}

function testIgnoredGitlinkFallback(dir: string, env: NodeJS.ProcessEnv) {
  const sub = mkdtempSync(join(tmpdir(), 'tooling-scope-gitlink-'))
  const subPath = p('vendor', 'sub')
  try {
    cloneFixture(dir, sub, env)
    writeEntry(
      sub,
      '.gitmodules',
      `[submodule "${subPath}"]\n\tpath = ${subPath}\n\turl = https://example.com/sub.git\n\tignore = all\n`,
    )
    mkdirSync(join(sub, subPath), { recursive: true })
    runGit(sub, env, 'add', '--all')
    runGit(sub, env, 'commit', '-qm', 'initial')
    const commit1 = runGit(sub, env, 'rev-parse', 'HEAD')
    writeEntry(sub, p(fixtureApp, 'src', 'sub-seed.ts'), 'export const s = 1\n')
    runGit(sub, env, 'add', '--all')
    runGit(sub, env, 'commit', '-qm', 'second')
    const commit2 = runGit(sub, env, 'rev-parse', 'HEAD')

    runGit(sub, env, 'update-index', '--add', '--cacheinfo', `160000,${commit1},${subPath}`)
    runGit(sub, env, 'commit', '-qm', 'base with ignored gitlink')
    const base = runGit(sub, env, 'rev-parse', 'HEAD')

    runGit(sub, env, 'update-index', '--cacheinfo', `160000,${commit2},${subPath}`)
    const gPath = p(fixtureApp, 'src', 'g.ts')
    writeEntry(sub, gPath, 'export const g = 1\n')
    runGit(sub, env, 'add', gPath)
    runGit(sub, env, 'commit', '-qm', 'pr updates ignored non-product gitlink and product file')

    const resolved = resolveMergedPr(sub, env, base)
    assert.equal(
      resolved.scope,
      'product-contract',
      'ignored non-Product gitlink update must select product-contract',
    )
    assert.ok(resolved.reason.includes(subPath))
  } finally {
    rmSync(sub, { recursive: true, force: true })
  }
}

function testOversizedBasePinFallback(dir: string, env: NodeJS.ProcessEnv) {
  const sub = mkdtempSync(join(tmpdir(), 'tooling-scope-oversized-'))
  try {
    cloneFixture(dir, sub, env)
    runGit(sub, env, 'add', '--all')
    runGit(sub, env, 'commit', '-qm', 'seed tree')
    const seed = runGit(sub, env, 'rev-parse', 'HEAD')
    const inheritedSha: string = JSON.parse(readFileSync(join(sub, marker), 'utf8')).upstreamCommit
    const hugeRes = spawnSync('git', ['hash-object', '-w', '--stdin'], {
      cwd: sub,
      env,
      input: Buffer.concat([
        Buffer.from(`{"upstreamCommit":"${inheritedSha}","pad":"`),
        Buffer.alloc(65 * 1024 * 1024, 0x61),
        Buffer.from('"}\n'),
      ]),
      encoding: 'utf8',
    })
    assert.equal(hugeRes.status, 0, hugeRes.stderr)
    const idxEnv = { ...env, GIT_INDEX_FILE: join(sub, '.git/oversized-index') }
    runGit(sub, idxEnv, 'read-tree', `${seed}^{tree}`)
    runGit(sub, idxEnv, 'update-index', '--cacheinfo', `100644,${hugeRes.stdout.trim()},${marker}`)
    const oversizedBase = runGit(
      sub,
      env,
      'commit-tree',
      runGit(sub, idxEnv, 'write-tree'),
      '-m',
      'oversized >64 MiB base pin',
    )
    // Keep the exact same 65 MiB marker unchanged and edit only one Product App source file
    // so only the >64 MiB blob cap fallback (not marker path diff or pin change) triggers product-contract.
    const srcBlob = spawnSync('git', ['hash-object', '-w', '--stdin'], {
      cwd: sub,
      env,
      input: 'export const oversizedCheck = 1\n',
      encoding: 'utf8',
    })
    assert.equal(srcBlob.status, 0, srcBlob.stderr)
    runGit(
      sub,
      idxEnv,
      'update-index',
      '--add',
      '--cacheinfo',
      `100644,${srcBlob.stdout.trim()},${p(fixtureApp, 'src', 'oversized.ts')}`,
    )
    const headTree = runGit(sub, idxEnv, 'write-tree')
    const prHead = runGit(
      sub,
      env,
      'commit-tree',
      headTree,
      '-p',
      oversizedBase,
      '-m',
      'product source edit under unchanged 65 MiB marker',
    )
    const mergeCheckout = runGit(
      sub,
      env,
      'commit-tree',
      headTree,
      '-p',
      oversizedBase,
      '-p',
      prHead,
      '-m',
      'merge product source edit',
    )
    runGit(sub, env, 'update-ref', '--no-deref', 'HEAD', mergeCheckout)
    const resolved = resolvePr(sub, oversizedBase, prHead, mergeCheckout)
    assert.equal(
      resolved.scope,
      'product-contract',
      'unchanged >64 MiB inheritance pin must fall back to product-contract without aborting',
    )
    assert.equal(
      resolved.reason,
      'Kit upgrade or symlink',
      'fallback must come from keepsFullSelection (>64 MiB pin cap), not path diff or catch',
    )
  } finally {
    rmSync(sub, { recursive: true, force: true })
  }
}

function testNoSelectToolingFixtureLeak(dir: string, env: NodeJS.ProcessEnv) {
  const samplePaths = [
    p('scripts', 'product', 'helper.ts'),
    p('docs', 'product', 'guide.md'),
    p('.github', 'workflows', 'product-deploy.yml'),
  ]
  const sub = mkdtempSync(join(tmpdir(), 'tooling-scope-selector-'))
  try {
    cloneFixture(dir, sub, env)
    copyFileSync(
      new URL('./select-tooling.ts', import.meta.url),
      join(sub, 'scripts/kit', 'select-tooling.ts'),
    )
    copyFileSync(
      join(import.meta.dirname, 'root-gate-tooling-scope.test.ts'),
      join(sub, 'scripts/kit', 'root-gate-tooling-scope.test.ts'),
    )
    runGit(sub, env, 'add', '--all')
    runGit(sub, env, 'commit', '-qm', 'base')
    const base = runGit(sub, env, 'rev-parse', 'HEAD')
    writeEntry(sub, samplePaths[0], 'export const helper = 1\n')
    writeEntry(sub, samplePaths[1], '# Guide\n')
    writeEntry(sub, samplePaths[2], 'name: Product\n')
    runGit(sub, env, 'add', '--all')
    runGit(sub, env, 'commit', '-qm', 'product-only files')
    const head = runGit(sub, env, 'rev-parse', 'HEAD')
    runGit(sub, env, 'checkout', '-q', '--detach', base)
    runGit(sub, env, 'merge', '--no-ff', '--no-edit', head)
    const checkout = runGit(sub, env, 'rev-parse', 'HEAD')
    const ev = join(sub, '.git/ev-select.json')
    writeFileSync(
      ev,
      JSON.stringify({ pull_request: { base: { sha: base }, head: { sha: head } } }),
    )
    const selected = spawnSync(
      process.execPath,
      [join(sub, 'scripts/kit', 'select-tooling.ts'), '--base', base, '--head', checkout],
      {
        cwd: sub,
        env: {
          ...env,
          GITHUB_EVENT_NAME: 'pull_request',
          GITHUB_EVENT_PATH: ev,
          GITHUB_SHA: checkout,
        },
        encoding: 'utf8',
      },
    )
    assert.equal(
      selected.status,
      3,
      `select-tooling.ts must skip Product-only PR (got status ${selected.status}): ${selected.stderr}`,
    )
  } finally {
    rmSync(sub, { recursive: true, force: true })
  }
}

function testAdvancedBaseDeletionFallback(fixture: ReturnType<typeof buildFixture>) {
  const { dir, base, git, put, prEnv } = fixture
  git('checkout', '-q', '--detach', base)
  put(exceptionsPath, '{"version":1,"exceptions":[]}\n')
  git('add', '--all')
  git('commit', '-qm', 'main adds zero-edit-exceptions')
  const baseParent = git('rev-parse', 'HEAD')

  git('checkout', '-q', '--detach', base)
  put(p(fixtureApp, 'src', 'adv.ts'), 'export const adv = 1\n')
  git('add', '--all')
  git('commit', '-qm', 'pr edits product app only')
  const head = git('rev-parse', 'HEAD')

  git('checkout', '-q', '--detach', baseParent)
  git('merge', '--no-ff', '--no-commit', head)
  rmSync(join(dir, exceptionsPath))
  git('add', '--all')
  git('commit', '-qm', 'merge dropping exceptions file')
  const checkout = git('rev-parse', 'HEAD')
  assertScope(
    dir,
    prEnv(base, head, checkout),
    'product-contract',
    'advanced-base merge removing zero-edit-exceptions.json must select product-contract',
  )
}

/** A Product whose base already omits a Kit App, then an ordinary Product App edit. */
function omittedAppPr({ dir, base, git, put, prEnv }: ReturnType<typeof buildFixture>) {
  git('checkout', '-q', '--detach', base)
  put(OMISSION_FILE, '{"version":1,"apps":["example-api"]}\n')
  rmSync(join(dir, 'apps/example-api'), { recursive: true, force: true })
  git('add', '--all')
  git('commit', '-qm', 'omit a Kit App')
  const omittedBase = git('rev-parse', 'HEAD')
  put(p(fixtureApp, 'src', 'omitted.ts'), 'export const omitted = 1\n')
  git('add', '--all')
  git('commit', '-qm', 'product change')
  const head = git('rev-parse', 'HEAD')
  git('checkout', '-q', '--detach', omittedBase)
  git('merge', '--no-ff', '--no-edit', head)
  return prEnv(omittedBase, head, git('rev-parse', 'HEAD'))
}

/** Every remaining command passes, yet a recipe that loses, repeats or unbinds a probe is refused. */
function testRequiredProbes(fixture: ReturnType<typeof buildFixture>) {
  const { dir, env, makePr, runGate } = fixture
  const manifestPath = join(dir, 'package.json')
  const canonical = readFileSync(manifestPath, 'utf8')
  const refuse = (runEnv: NodeJS.ProcessEnv, path: string, ...args: string[]) => {
    const cookies = 'test:root-gate-better-auth:cookies'
    const dropped = [cookies, 'test:lock-ranges', 'test:merge-gate']
    const cases: [string, string[], string | undefined, RegExp][] = [
      [
        'dropped probes',
        fixtureTasks.filter((task) => !dropped.includes(task)),
        undefined,
        new RegExp(`missing: ${dropped.join(', ')}$`, 'm'),
      ],
      ['duplicated probe', [...fixtureTasks, cookies], undefined, /duplicate tasks/],
      ['unbound probe', fixtureTasks, cookies, new RegExp(`missing script: ${cookies}$`, 'm')],
    ]
    for (const [label, tasks, unbound, reason] of cases) {
      const manifest = JSON.parse(canonical)
      manifest.scripts['validate:tooling'] = `${rootGateLaunch} ${tasks.join(' ')}`
      if (unbound) delete manifest.scripts[unbound]
      writeFileSync(manifestPath, JSON.stringify(manifest))
      const run = runGate(runEnv, ...args)
      assert.notEqual(run.status, 0, `${path}: ${label} must fail\n${run.stdout}`)
      assert.match(run.stderr, reason, `${path}: ${label}`)
      assert.equal(run.stdout.includes('root-gate:task'), false, `${path}: ${label}: no task runs`)
    }
    writeFileSync(manifestPath, canonical)
  }

  const normal = makePr([[p(fixtureApp, 'src', 'probe.ts'), 'export const probe = 1\n']])
  assertPlanScope(runGate, normal, 'product-compat', 'normal Product PR')
  refuse(normal, 'normal', '--plan')

  const fallback = { ...normal, GITHUB_EVENT_PATH: join(dir, '.git/absent-event.json') }
  assertPlanScope(runGate, fallback, 'product-contract', 'unverifiable event')
  refuse(fallback, 'fallback', '--plan')
  refuse({ ...env, GITHUB_ACTIONS: '' }, 'local run')

  const omitted = omittedAppPr(fixture)
  assertPlanScope(runGate, omitted, 'product-compat', 'Product that omits a Kit App')
  refuse(omitted, 'omitted App', '--plan')
}

/** The pre-push lane of a Product whose manifest no longer holds `validate:tooling`. */
function testProductPushLane({ dir, base, env, git, put }: ReturnType<typeof buildFixture>) {
  git('checkout', '-q', '--detach', base)
  const local = Object.fromEntries(
    Object.entries(env).filter(([name]) => !name.startsWith('GITHUB_')),
  )
  const ran = join(dir, '.git/ran')
  const lane = (change: (scripts: Record<string, string>) => void = () => {}) => {
    const scripts: Record<string, string> = {
      'validate:full': `${rootGateLaunch} test:coverage`,
      'test:coverage': 'exit 1',
    }
    for (const task of productPushToolingTasks) scripts[task] = `echo ${task} >> .git/ran`
    change(scripts)
    put(
      'package.json',
      JSON.stringify({ workspaces: ['apps/*'], trustedDependencies: [], scripts }),
    )
    writeFileSync(ran, '')
    const result = spawnSync(
      process.execPath,
      [...gateFlags, 'run', 'validate:full', '--', '--product-tooling'],
      { cwd: dir, env: local, encoding: 'utf8' },
    )
    return { ...result, ran: readFileSync(ran, 'utf8').split('\n').filter(Boolean) }
  }
  put('scripts/kit/test-coverage.ts', '')
  const passed = lane()
  assert.equal(passed.status, 0, passed.stdout + passed.stderr)
  assert.deepEqual(passed.ran.sort(), [...productPushToolingTasks].sort(), 'every proof runs once')
  assert.match(passed.stdout, /root-gate: Product tooling passed/)
  assert.doesNotMatch(passed.stdout, /full Root passed/)

  for (const task of ['test:lock-ranges', 'test:merge-gate', 'test:deploy-verify']) {
    const failed = lane((scripts) => {
      scripts[task] = 'exit 23'
    })
    assert.equal(failed.status, 23, `failing ${task}: ${failed.stdout}${failed.stderr}`)
    const missing = lane((scripts) => {
      delete scripts[task]
    })
    assert.equal(missing.status, 1, `missing ${task}: ${missing.stdout}${missing.stderr}`)
  }

  rmSync(join(dir, marker))
  git('remote', 'add', 'origin', 'https://github.com/go-silex/unkillable-kit.git')
  const kit = lane()
  assert.equal(kit.status, 1)
  assert.match(kit.stderr, /--product-tooling requires a Product checkout/)
  assert.deepEqual(kit.ran, [])
  git('remote', 'remove', 'origin')
  git('checkout', '-q', '--', '.')
  git('clean', '-fdq')
}

function testToolingScopeCases() {
  assert.throws(() => toolingShardCount('kit', 'product-compat'), /Kit mode only supports full/)
  const fixture = buildFixture()
  const { dir, env, makePr, runGate } = fixture
  try {
    const compatEnv = makePr([
      [p(fixtureApp, 'src', 'a.ts'), 'export const a = 1\n'],
      [p('docs', 'product', 'guide.md'), '# Guide\n'],
      [p('scripts', 'product', 'helper.ts'), 'export const ok = true\n'],
      [p('.github', 'workflows', 'product-deploy.yml'), 'name: Product\n'],
    ])
    assertPlanScope(runGate, compatEnv, 'product-compat', 'eligible product-owned non-manifest PR')

    const receipts = join(dir, '.git/compat-receipts')
    runShards(runGate, compatEnv, receipts)
    const joined = runGate(
      compatEnv,
      '--ci-tooling-join',
      receipts,
      '--producers-result',
      'success',
    )
    assert.equal(joined.status, 0, `compat join: ${joined.stderr}`)
    assert.match(joined.stdout, /product-compat/)

    testSameCheckoutScopeRefusal(dir, runGate, compatEnv, receipts)

    // The probe contract is a receipt input: an edit refuses receipts of the former contract.
    const contract = join(dir, 'scripts/kit/root-gate-product-probes.ts')
    const contractText = readFileSync(contract, 'utf8')
    writeFileSync(contract, `${contractText}\n`)
    const stale = runGate(compatEnv, '--ci-tooling-join', receipts, '--producers-result', 'success')
    writeFileSync(contract, contractText)
    assert.notEqual(stale.status, 0, 'join must refuse receipts of another probe contract')
    assert.match(stale.stderr, /tooling receipt mismatch: runnerHash/)

    testRequiredProbes(fixture)
    testProductPushLane(fixture)

    assertScope(
      dir,
      makePr(
        [[p(fixtureApp, 'src', 'a.ts'), 'export const a = 2\n']],
        [[p(fixtureApp, 'src', 'other.ts'), 'export const other = 1\n']],
      ),
      'product-compat',
      'baseAdvanced eligible product change',
    )

    const fullInputs: [string, string, string][] = [
      ['bun.lock', `${lock}\n`, 'bun.lock'],
      ['.github/dependabot.yml', 'version: 2\n', 'dependabot config'],
      [p('config', 'product', 'coverage-order.txt'), `${fixtureApp}\n`, 'coverage-order'],
      [
        p('config', 'product', 'coverage-partitions.txt'),
        `${fixtureApp} 2\n`,
        'coverage-partitions',
      ],
      [p('config', 'product', 'coverage-file-weights.json'), '{}\n', 'coverage-file-weights'],
      [
        p('config', 'product', 'lock-policy.json'),
        '{"sources":[],"scopes":{},"trustedDependencies":[]}\n',
        'lock-policy',
      ],
      [
        fixtureAppManifest,
        '{"name":"@product/scope-fixture-web","scripts":{"typecheck":"tsc"}}\n',
        'product app manifest',
      ],
      [p(fixtureApp, '.gitattributes'), '*.json eol=crlf\n', 'app-local .gitattributes'],
      ['biome.json', '{"linter":{"enabled":true}}\n', 'unauthorized biome.json edit'],
    ]
    for (const [path, content, label] of fullInputs)
      assertScope(
        dir,
        makePr([[path, content]]),
        'product-contract',
        `${label} stays product-contract`,
      )

    assertScope(
      dir,
      makePr(
        [[p(fixtureApp, 'src', 'c.ts'), 'export const c = 1\n']],
        [[marker, pin('b'.repeat(40))]],
      ),
      'product-contract',
      'baseAdvanced Kit upgrade',
    )
    testAdvancedBaseDeletionFallback(fixture)
    assertScope(
      dir,
      makePr([[marker, pin('c'.repeat(40))]]),
      'product-contract',
      'direct Kit upgrade',
    )
    assertScope(
      dir,
      makePr([[OMISSION_FILE, '{"version":1,"apps":["example-api"]}\n']], undefined, [
        'apps/example-api',
      ]),
      'product-contract',
      'omission file',
    )
    assertScope(
      dir,
      makePr([[p(fixtureApp, 'link'), { link: 'package.json' }]]),
      'product-contract',
      'symlink in PR',
    )
    assertScope(
      dir,
      makePr([['scripts/kit/touched.ts', '// x\n']]),
      'product-contract',
      'Kit script touched',
    )
    assertScope(dir, makePr([]), 'product-contract', 'empty PR diff')
    assertPlanScope(
      runGate,
      { ...env, GITHUB_EVENT_NAME: 'push', GITHUB_SHA: runGit(dir, env, 'rev-parse', 'HEAD') },
      'full',
      'Product push (outer-proof shape)',
    )
    assertScope(dir, { ...env, GITHUB_ACTIONS: '' }, 'full', 'outside hosted CI')
    const hosted = (GITHUB_EVENT_NAME: string, GITHUB_REF?: string) => ({
      ...env,
      GITHUB_EVENT_NAME,
      GITHUB_REF,
    })
    for (const ref of ['refs/heads/main', 'refs/heads/staging'])
      assertScope(dir, hosted('push', ref), 'product-contract', `Product push ${ref}`)
    assertScope(
      dir,
      hosted('workflow_dispatch', 'refs/heads/main'),
      'product-contract',
      'Product dispatch',
    )
    assertScope(dir, hosted('push', 'refs/heads/other'), 'full', 'undeclared push branch')
    assertScope(dir, hosted('merge_group'), 'full', 'undeclared event')

    testUnverifiableContextFallbacks(fixture, compatEnv)
    testPreExistingExceptions(dir, env)
    testCommittedPolicyIgnoresWorkingTree(dir, env)
    testIgnoredGitlinkFallback(dir, env)
    testOversizedBasePinFallback(dir, env)
    testNoSelectToolingFixtureLeak(dir, env)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function isExistingFile(path: string): boolean {
  return existsSync(path) && statSync(path).isFile()
}

function resolveLocalKitImport(abs: string, spec: string): string | undefined {
  const base = resolve(dirname(abs), spec)
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.mts`,
    `${base}.mjs`,
    `${base}.js`,
    `${base}.sh`,
    join(base, 'index.ts'),
  ]
  const hit = candidates.find(isExistingFile)
  if (!hit) return undefined
  const next = relative(repoRoot, hit)
  return next.startsWith('scripts/kit/') ? next : undefined
}

const selfRel = 'scripts/kit/root-gate-tooling-scope.test.ts'

function collectReferencedKitPaths(rel: string, abs: string, text: string): string[] {
  const refs: string[] = []
  for (const [, spec] of text.matchAll(
    /(?:(?:from|import)\s+|(?:import|require)\s*\()\s*['"](\.[^'"]+)['"]/g,
  )) {
    const next = resolveLocalKitImport(abs, spec)
    if (next) refs.push(next)
  }
  if (rel === selfRel) return refs
  for (const [scriptRef] of text.matchAll(/scripts\/kit\/[A-Za-z0-9_./-]+\.(?:ts|mts|mjs|js|sh)/g))
    refs.push(scriptRef)
  for (const [, shName] of text.matchAll(/['"]([A-Za-z0-9._-]+\.sh)['"]/g)) {
    for (const baseDir of [dirname(abs), join(repoRoot, 'scripts/kit')]) {
      const cand = join(baseDir, shName)
      if (isExistingFile(cand)) refs.push(relative(repoRoot, cand))
    }
  }
  return refs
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
    for (const next of collectReferencedKitPaths(rel, abs, text)) stack.push(next)
  }
  return [...seen]
}

function taskKitFiles(scripts: Record<string, string>, task: string): string[] {
  const entries = [...(scripts[task] ?? '').matchAll(/scripts\/kit\/[A-Za-z0-9_./-]+\.ts/g)]
    .map(([m]) => m)
    .filter((rel) => !rel.includes('hermetic-git-preload'))
  return [...new Set(entries.flatMap(collectTransitiveKitFiles))]
}

// Audited files reachable from omitted validate:tooling tasks that invoke `git ls-files` or
// `Bun.Glob` exclusively on synthetic tmp fixtures, Kit-owned paths (`packages/`, `scripts/kit/`),
// or manifest/config inputs already excluded from `product-compat` diffs. Any new file added to an
// omitted task's transitive graph using `ls-files` or `Bun.Glob` fails this audit immediately.
const accountedOmittedEnumFiles = new Set([
  'scripts/kit/check-banned-strings.ts',
  'scripts/kit/check-tsconfig-orphans.ts',
  'scripts/kit/check-zero-edit-zones.ts',
  'scripts/kit/check_file_length.ts',
  'scripts/kit/ci-join-no-node.test.ts',
  'scripts/kit/configure-product-dependabot.ts',
  'scripts/kit/dogfood-zero-edit.ts',
  'scripts/kit/lib/checkout-ls-files.ts',
  'scripts/kit/lib/create-product-identity.ts',
  'scripts/kit/lib/create-product-projection.ts', // generated Product fixture only
  'scripts/kit/lib/deploy-gate-check.ts',
  'scripts/kit/lib/gate-launch.ts',
  'scripts/kit/lib/kit-apps.ts',
  'scripts/kit/lib/kit-only.ts', // exact parent-owned files in a clean clone
  'scripts/kit/lib/kit-only-check.ts', // exact paths from the pinned Kit policy
  'scripts/kit/lib/kit-upgrade-omission-cases.ts', // disposable Git conflict fixture
  'scripts/kit/lib/kit-upgrade-omissions.ts',
  'scripts/kit/lib/lefthook-snapshot.ts',
  'scripts/kit/lib/omission-fixture.ts',
  'scripts/kit/lib/product-dependabot.ts',
  'scripts/kit/lib/tsconfig-records-selftest.ts',
  'scripts/kit/product-root-gate.test.ts',
  'scripts/kit/root-gate-env.test.ts',
  'scripts/kit/root-gate-local-selection.ts',
  'scripts/kit/root-gate-recipe.ts', // hashes the checkout-ls-files.ts helper, not a file listing
  'scripts/kit/root-gate-tooling-selection.ts',
  'scripts/kit/root-gate.test.ts',
  'scripts/kit/select-tooling.test.ts',
  'scripts/kit/test-coverage-order.ts',
  'scripts/kit/test-kit-upgrade.ts',
  'scripts/kit/test-product-dependabot.ts',
  'scripts/kit/test-tsconfig-orphans.ts',
])

// Audited files reachable from omitted validate:tooling tasks that call `readdirSync(`.
// Every listed file scans only tmp fixtures, Kit-owned paths, excluded `apps/*/package.json`
// manifests (`test-coverage.ts:68`, `root-gate-enrollment.ts`, `root-gate-recipe.ts`, `kit-apps.ts`),
// or the named tooling-artifact directory (`root-gate-probe-receipts.ts`, the join inventory
// formerly in `root-gate-tooling.ts`). Any newly introduced `readdirSync(` helper (such as a
// live `apps/` walker) fails this audit.
const accountedOmittedReaddirFiles = new Set([
  'scripts/kit/check-adr-frontmatter.ts',
  'scripts/kit/check-debt.ts',
  'scripts/kit/check-migrations-contract.ts',
  'scripts/kit/check-typescript-major.ts',
  'scripts/kit/check_lib.ts',
  'scripts/kit/create-product-templates.ts',
  'scripts/kit/extract-compose-proof.ts',
  'scripts/kit/extract-dry-run.ts',
  'scripts/kit/extract-residency.ts',
  'scripts/kit/kit-schema-sync.ts',
  'scripts/kit/lib/create-product-preflight-snapshot.ts',
  'scripts/kit/lib/fixture-modules.ts',
  'scripts/kit/lib/gate-launch.ts',
  'scripts/kit/lib/kit-apps.ts',
  'scripts/kit/lib/kit-schema-self-test.ts',
  'scripts/kit/lib/outer-proof-receipts.ts',
  'scripts/kit/lib/root-gate-receipt.ts',
  'scripts/kit/lib/tsconfig-compiler-records.ts',
  'scripts/kit/lib/wrangler-d1.ts',
  'scripts/kit/lock-provenance/policy.ts',
  'scripts/kit/product-identity.ts',
  'scripts/kit/product-root-gate.test.ts',
  'scripts/kit/root-gate-ci-context.test.ts',
  'scripts/kit/root-gate-coverage-measure.ts',
  'scripts/kit/root-gate-enrollment.ts',
  'scripts/kit/root-gate-env.test.ts',
  'scripts/kit/root-gate-parts.ts',
  'scripts/kit/root-gate-probe-receipts.ts',
  'scripts/kit/root-gate-recipe.ts',
  'scripts/kit/root-gate-tooling-inputs.ts',
  'scripts/kit/root-gate.test.ts',
  'scripts/kit/root-gate.ts',
  'scripts/kit/select-tooling.test.ts',
  'scripts/kit/skin/skin-state.ts',
  'scripts/kit/skin/skin-sync-edges.test.ts',
  'scripts/kit/skin/skin-sync-guards.test.ts',
  'scripts/kit/skin/skin-tree.ts',
  'scripts/kit/test-coverage.ts',
  'scripts/kit/test-create-product-identity.ts',
  'scripts/kit/test-create-product-templates.ts',
  'scripts/kit/test-dogfood-zero-edit.ts',
  'scripts/kit/test-hermetic-git.ts',
  'scripts/kit/test-kit-schema-sync.ts',
  'scripts/kit/test-kit-upgrade.ts',
  'scripts/kit/test-pin-staging.ts',
  'scripts/kit/test-promote-deploy.ts',
  'scripts/kit/test-self-test-runner.ts',
  'scripts/kit/test-trufflehog-pin.ts',
  'scripts/kit/test-worktree-hooks.ts',
  'scripts/kit/worktree-setup.ts',
])

// Audited files reachable from omitted validate:tooling tasks that match `cwd: root|ROOT|repo...`
// or `preflight(root)`. Every listed test passes an explicit `*_ROOT` fixture override, clones
// `upstreamCommit` (not Product HEAD), uses a temp `root`/`repo` parameter, runs against stubs,
// formats generated text on stdin (`product-identity.ts`), runs only inside a disposable clone
// (`lefthook-pre-commit.ts`, `lefthook-snapshot.ts`), or checks solely Kit-owned files. Any new
// omitted test invoking a live checkout subprocess (such as `preflight(root)`) fails this audit
// immediately.
const accountedOmittedRootCwdFiles = new Set([
  'scripts/kit/check-debt.ts',
  'scripts/kit/check-lock-ranges.ts',
  'scripts/kit/check-tsconfig-orphans.ts',
  'scripts/kit/check-zero-edit-zones.ts',
  'scripts/kit/configure-product-dependabot.ts',
  'scripts/kit/inheritance-preflight.ts',
  'scripts/kit/lefthook-pre-commit.ts',
  'scripts/kit/lib/checkout-integrity.ts',
  'scripts/kit/lib/checkout-ls-files.ts',
  'scripts/kit/lib/create-product-identity.ts',
  'scripts/kit/lib/deploy-verify-config-test.ts',
  'scripts/kit/lib/kit-apps.ts',
  'scripts/kit/lib/kit-only.ts', // the destination of creation, never a Product App source
  'scripts/kit/lib/lefthook-snapshot.ts',
  'scripts/kit/lib/materialize-tree.ts',
  'scripts/kit/lib/product-dependabot.ts',
  'scripts/kit/lib/wrangler-d1.ts',
  'scripts/kit/merge-gate-wire.test-support.ts',
  'scripts/kit/product-identity.ts',
  'scripts/kit/promote-deploy.ts',
  'scripts/kit/resolve-tree-identity.ts',
  'scripts/kit/root-gate-ci-context.test.ts',
  'scripts/kit/root-gate-ci-context.ts',
  'scripts/kit/root-gate-coverage-weights-cli.ts',
  'scripts/kit/root-gate-local-manifests.ts',
  'scripts/kit/root-gate-local-selection.test.ts',
  'scripts/kit/root-gate-local-selection.ts',
  'scripts/kit/root-gate-local-tree.ts',
  'scripts/kit/root-gate-parts.ts',
  'scripts/kit/root-gate-push-selection.ts',
  'scripts/kit/root-gate-tasks.ts',
  'scripts/kit/root-gate-tooling-inputs.ts',
  'scripts/kit/root-gate-tooling-selection.ts',
  'scripts/kit/root-gate.ts',
  'scripts/kit/run-kit-app-task.ts',
  'scripts/kit/select-tooling.test.ts',
  'scripts/kit/test-create-product-templates.ts',
  'scripts/kit/test-deps-guard.ts',
  'scripts/kit/test-e2e-ci.ts',
  'scripts/kit/test-extract-dry-run.ts',
  'scripts/kit/test-merge-gate.ts',
  'scripts/kit/test-product-dependabot.ts',
  'scripts/kit/test-self-test-runner.ts',
  'scripts/kit/test-trufflehog-pin.ts',
  'scripts/kit/test-wrangler-migrations-dir.ts',
])

function assertOmittedTaskIndependent(
  scripts: Record<string, string>,
  task: string,
  compatCfgRe: RegExp,
) {
  for (const rel of taskKitFiles(scripts, task)) {
    if (rel === selfRel) continue
    const text = readFileSync(join(repoRoot, rel), 'utf8')
    assert.doesNotMatch(
      text,
      compatCfgRe,
      `${task} (${rel}) reads live compat root config outside productCompatToolingTasks`,
    )
    if (rel !== 'scripts/kit/lib/gate-launch.ts') {
      assert.doesNotMatch(
        text,
        /\b(?:assertLaunch|assertYamlDependency)\(/,
        `${task} (${rel}) runs live-checkout launch probe via gate-launch — add to productCompatToolingTasks`,
      )
    }
    if (!accountedOmittedEnumFiles.has(rel)) {
      assert.doesNotMatch(
        text,
        /\bls-files\b|\bBun\.Glob\b/,
        `${task} (${rel}) invokes ls-files/Bun.Glob outside audited omitted files — add to productCompatToolingTasks or audit inputs`,
      )
    }
    if (!accountedOmittedReaddirFiles.has(rel)) {
      assert.doesNotMatch(
        text,
        /\breaddirSync\(/,
        `${task} (${rel}) calls readdirSync outside audited omitted files — add to productCompatToolingTasks or audit inputs`,
      )
    }
    if (!accountedOmittedRootCwdFiles.has(rel)) {
      assert.doesNotMatch(
        text,
        /\bcwd:\s*(?:root|kitRoot|ROOT|repo|repoRoot|process\.cwd\(\))|\bpreflight\(\s*(?:root|kitRoot|ROOT)\s*[,)]/,
        `${task} (${rel}) runs live-root subprocess outside audited omitted files — add to productCompatToolingTasks or audit inputs`,
      )
    }
  }
}

function testCompatStaticIndependence() {
  const contractSource = readFileSync(
    join(repoRoot, 'scripts/kit/root-gate-product-contract.ts'),
    'utf8',
  )
  assert.doesNotMatch(
    contractSource,
    /['"]node:fs['"]/,
    'root-gate-product-contract.ts must read policy strictly from committed Git blobs, never node:fs',
  )
  assert.doesNotMatch(
    contractSource,
    /tooling-shards|root-gate-tooling['"]/,
    'product contract must not depend on Kit packing',
  )
  const scopeSource = readFileSync(join(repoRoot, 'scripts/kit/root-gate-tooling-scope.ts'), 'utf8')
  assert.match(
    scopeSource,
    /resolveProductContract\(root\)/,
    'legacy scope must delegate to the shared selection',
  )
  assert.match(
    scopeSource,
    /selected\.scope === 'full'/,
    'legacy scope must map an ineligible context back to the whole recipe',
  )
  assert.doesNotMatch(
    scopeSource,
    /['"]node:fs['"]/,
    'root-gate-tooling-scope.ts must not read the working tree for scope policy',
  )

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
  for (const task of productContractToolingTasks)
    assert.ok(full.includes(task), `productContractToolingTasks names missing task: ${task}`)
  for (const task of full.filter((t) => t.startsWith('test:root-gate-better-auth:')))
    assert.ok(compatSet.has(task), `ADR-0027 requires ${task} in productCompatToolingTasks`)
  // ADR-0034 D4: both delivery suites stay on Products while D1 holds their removal.
  assert.deepEqual(
    productContractToolingTasks.filter((task) => !compatSet.has(task)),
    ['test:merge-gate', 'test:dependabot-alert-slack'],
  )
  // Opt-in on Products, still proven by the whole recipe in the Kit and in the outer proof.
  for (const suite of [
    'release-prepare',
    'promote-deploy',
    'pin-staging',
    'deploy-verify',
    'production-alerts',
  ]) {
    assert.ok(full.includes(`test:${suite}`), `the Kit must keep test:${suite}`)
    assert.ok(productPushToolingTasks.includes(`test:${suite}`), `pre-push keeps test:${suite}`)
  }
  for (const task of productContractToolingTasks)
    assert.ok(productPushToolingTasks.includes(task), `pre-push keeps ${task}`)
  for (const required of [
    'test:gallery',
    'test:stack-contract',
    'test:doc-hygiene',
    'test:bun-version',
    'test:ci-preflight',
  ])
    assert.ok(compatSet.has(required), `${required} must stay in productCompatToolingTasks`)
  assert.ok(
    taskKitFiles(pkg.scripts, 'test:promote-deploy').includes('scripts/kit/actionlint-check.sh'),
    'transitive collector must follow referenced shell helpers',
  )
  assert.ok(
    taskKitFiles(pkg.scripts, 'test:product-root-gate').includes(selfRel),
    'transitive collector must follow bare side-effect imports (product-root-gate -> tooling-scope.test)',
  )
  assert.ok(
    taskKitFiles(pkg.scripts, 'test:skin-adapter').includes(
      'scripts/kit/skin/skin-sync-edges.test.ts',
    ),
    'transitive collector must follow bare side-effect imports in skin tests',
  )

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

function runRecipe(
  dir: string,
  runEnv: NodeJS.ProcessEnv,
  script: 'validate:full' | 'validate:tooling',
  ...args: string[]
) {
  return spawnSync(process.execPath, [...gateFlags, 'run', script, '--', ...args], {
    cwd: dir,
    env: runEnv,
    encoding: 'utf8',
  })
}

/**
 * Real `validate:full -- --product-contract --plan` on the scope fixture after the Kit commands
 * and Kit-only files are gone. Probe scripts stay the repository commands; nothing is stubbed.
 * The gate selects; this only cross-checks the published 21/23 lists.
 */
function testStrippedProductContract() {
  const { dir, env, git, put, prEnv } = buildFixture()
  try {
    const policy = kitOnly(readFileSync(join(repoRoot, ZONES_FILE), 'utf8'))
    assert.ok(policy)
    const source = readFileSync(join(repoRoot, 'package.json'), 'utf8')
    const real = JSON.parse(source)
    const productScripts = JSON.parse(productManifest(source, policy)).scripts
    for (const task of productContractToolingTasks) {
      assert.equal(productScripts[task], real.scripts[task])
      assert.ok(productScripts[task] && !productScripts[task].includes('process.exit(0)'))
    }
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
      workspaces: string[]
      trustedDependencies: unknown[]
    }
    put('package.json', `${JSON.stringify({ ...manifest, scripts: productScripts })}\n`)
    // The scope fixture only carries the gate and its imports, not a whole Kit checkout.
    for (const rel of policy.files) rmSync(join(dir, rel), { force: true })
    git('add', '--all')
    git('commit', '-qm', 'strip kit tooling')
    const hosted = (event: string, ref?: string) => ({
      ...env,
      GITHUB_EVENT_NAME: event,
      GITHUB_REF: ref,
      GITHUB_SHA: git('rev-parse', 'HEAD'),
    })
    const contract = runRecipe(
      dir,
      hosted('workflow_dispatch', 'refs/heads/main'),
      'validate:full',
      '--product-contract',
      '--plan',
    )
    assert.equal(contract.status, 0, contract.stderr)
    const contractPlan = JSON.parse(contract.stdout) as {
      toolingScope: string
      toolingTasks: string[]
      toolingShards: { count: number }[]
    }
    assert.equal(contractPlan.toolingScope, 'product-contract')
    assert.equal(contractPlan.toolingTasks.length, 23)
    assert.deepEqual(contractPlan.toolingTasks, [...productContractToolingTasks])
    assert.equal(contractPlan.toolingShards.length, 2)

    const stripped = git('rev-parse', 'HEAD')
    git('checkout', '-q', '--detach', stripped)
    put(p(fixtureApp, 'src', 'kept.ts'), 'export const kept = 1\n')
    git('add', '--all')
    git('commit', '-qm', 'product source')
    const prHead = git('rev-parse', 'HEAD')
    git('checkout', '-q', '--detach', stripped)
    git('merge', '--no-ff', '--no-edit', prHead)
    const compat = runRecipe(
      dir,
      prEnv(stripped, prHead, git('rev-parse', 'HEAD')),
      'validate:full',
      '--product-contract',
      '--plan',
    )
    assert.equal(compat.status, 0, compat.stderr)
    const compatPlan = JSON.parse(compat.stdout) as {
      toolingScope: string
      toolingTasks: string[]
      toolingShards: { count: number }[]
    }
    assert.equal(compatPlan.toolingScope, 'product-compat')
    assert.equal(compatPlan.toolingTasks.length, 21)
    assert.deepEqual(compatPlan.toolingTasks, [...productCompatToolingTasks])
    assert.equal(compatPlan.toolingShards.length, 2)
    assert.deepEqual(
      contractPlan.toolingTasks.filter((task) => !compatPlan.toolingTasks.includes(task)),
      ['test:merge-gate', 'test:dependabot-alert-slack'],
    )
    const contractBatches = productProbeBatches(contractPlan.toolingTasks)
    const compatBatches = productProbeBatches(compatPlan.toolingTasks)
    assert.equal(contractBatches.length, 2)
    assert.equal(compatBatches.length, 2)
    assert.notDeepEqual(contractBatches[0], compatBatches[0])
    assert.notDeepEqual(contractBatches[1], compatBatches[1])
    // The producers and the join run in the same stripped tree; only the probe bodies are stand-ins.
    const standIns = { ...productScripts }
    for (const task of productContractToolingTasks) standIns[task] = 'bun -e "process.exit(0)"'
    put('package.json', `${JSON.stringify({ ...manifest, scripts: standIns })}\n`)
    git('add', '--all')
    git('commit', '-qm', 'stand-in probes')
    const contractGate = (runEnv: NodeJS.ProcessEnv, ...args: string[]) =>
      runRecipe(dir, runEnv, 'validate:full', '--product-contract', ...args)
    const producerEnv = hosted('workflow_dispatch', 'refs/heads/main')
    const receipts = join(dir, '.git/stripped-receipts')
    runShards(contractGate, producerEnv, receipts)
    const joined = contractGate(
      producerEnv,
      '--ci-tooling-join',
      receipts,
      '--producers-result',
      'success',
    )
    assert.equal(joined.status, 0, `stripped contract join: ${joined.stderr}`)

    delete productScripts['test:merge-gate']
    put('package.json', `${JSON.stringify({ ...manifest, scripts: productScripts })}\n`)
    const missing = runRecipe(
      dir,
      hosted('workflow_dispatch', 'refs/heads/main'),
      'validate:full',
      '--product-contract',
      '--plan',
    )
    assert.notEqual(missing.status, 0, 'a missing mandatory probe must be refused')
    assert.match(missing.stderr, /missing script: test:merge-gate/)

    put('package.json', `${JSON.stringify({ ...manifest, scripts: real.scripts })}\n`)
    rmSync(join(dir, marker))
    git('add', '--all')
    git('commit', '-qm', 'kit without tooling shards')
    const kit = runRecipe(
      dir,
      hosted('workflow_dispatch', 'refs/heads/main'),
      'validate:tooling',
      '--plan',
    )
    assert.notEqual(kit.status, 0, 'a Kit without lib/tooling-shards.ts must be refused')
    assert.match(kit.stderr, /tooling-shards\.ts/)
    assert.doesNotMatch(kit.stdout, /"toolingScope"/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

testToolingScopeCases()
testStrippedProductContract()
testCompatStaticIndependence()
console.log('root-gate-tooling-scope.test: OK')
