import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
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
import { coverageReceiptName, enabled, evaluate, type Job } from './lib/workflow-expressions.ts'
import { hasProductMarker, resolveTreeIdentity } from './resolve-tree-identity.ts'
import {
  hasAppManifestAt,
  hasSymlink,
  keepsFullSelection,
  kitUpgraded,
  readCommittedBlob,
} from './root-gate-ci-context'
import { gateFlags, rootGateLaunch } from './root-gate-recipe'

type BaseMove = 'none' | 'advanced' | 'unrelated'
// The Root gate refuses an unreadable lock before it plans, so a changed lock stays valid.
const lock = (indent?: number) =>
  `${JSON.stringify({ lockfileVersion: 1, workspaces: { '': {} }, packages: {} }, null, indent)}\n`
const marker = 'config/product/inheritance.json'
const pin = (upstreamCommit: string, extra: object = {}) =>
  `${JSON.stringify({ upstreamCommit, ...extra })}\n`
// A path alone gets a placeholder change; a pair also gives its new content or link target.
type Entry = string | [string, string | { link: string }]
type Change = (paths: Entry[], removals?: string[], baseMove?: BaseMove) => void

function fixture(
  exercise: (repo: string, env: NodeJS.ProcessEnv, change: Change) => void,
  omitted: string[] = [],
) {
  const repo = mkdtempSync(join(tmpdir(), 'root-coverage-context-'))
  const env: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(GIT_|GITHUB_|COVERAGE_)/.test(key)),
  )
  Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'root-gate@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture',
    GIT_COMMITTER_EMAIL: 'root-gate@example.invalid',
  })
  const git = (...args: string[]) => {
    const result = spawnSync('git', args, { cwd: repo, env, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  function write(path: string, content: string | { link: string }) {
    const target = join(repo, path)
    mkdirSync(dirname(target), { recursive: true })
    if (typeof content === 'string') writeFileSync(target, content)
    else symlinkSync(content.link, target)
  }
  try {
    git('init', '-q')
    write(
      'package.json',
      JSON.stringify({
        workspaces: ['apps/*', 'packages/*'],
        trustedDependencies: [],
        scripts: {
          'validate:full': `${rootGateLaunch} test:coverage`,
          'test:coverage': `bun ${gateFlags.join(' ')} run scripts/kit/test-coverage.ts`,
        },
      }),
    )
    write(
      'config/kit/zero-edit-zones.json',
      JSON.stringify({
        version: 1,
        protected_prefixes: ['example-api', 'example-web', ...omitted]
          .map((name) => `apps/${name}/`)
          .concat('packages/'),
        omittable_apps: omitted,
      }),
    )
    write('bun.lock', lock())
    for (const config of ['bunfig.gates.toml', 'lock-policy.json']) {
      write(
        `config/kit/${config}`,
        readFileSync(join(import.meta.dirname, '../../config/kit', config), 'utf8'),
      )
    }
    for (const app of ['example-api', 'example-web', 'fixture-web', 'fixture-api', ...omitted]) {
      write(
        `apps/${app}/package.json`,
        JSON.stringify({
          name: app,
          scripts: { typecheck: 'tsc', 'test:coverage': 'vitest run --coverage' },
        }),
      )
    }
    write(
      'scripts/kit/test-coverage.ts',
      `import { existsSync } from 'node:fs'
if (process.env.COVERAGE_LIST_PARTS === '1') console.log('apps/example-api 2\\napps/fixture-api 3')
else {
  console.log('apps/example-api\\npackages/core\\napps/example-web\\napps/fixture-api')
  if (existsSync('apps/fixture-web/package.json')) console.log('apps/fixture-web')
}
`,
    )
    for (const name of readdirSync(import.meta.dirname)) {
      if (
        /^(?:root-gate(?:-.+)?|select-tooling|resolve-tree-identity|check-lock-provenance|check-release-age-excludes)\.ts$/.test(
          name,
        ) &&
        !name.endsWith('.test.ts')
      ) {
        copyFileSync(join(import.meta.dirname, name), join(repo, 'scripts/kit', name))
      }
    }
    for (const path of ['lib', 'lock-provenance']) {
      cpSync(join(import.meta.dirname, path), join(repo, 'scripts/kit', path), { recursive: true })
    }
    if (omitted.length) {
      git('add', '--all')
      git('commit', '-qm', 'inherited Kit')
      write(marker, pin(git('rev-parse', 'HEAD')))
      write(OMISSION_FILE, JSON.stringify({ version: 1, apps: omitted }))
      for (const name of omitted) rmSync(join(repo, 'apps', name), { recursive: true })
    } else write(marker, pin('a'.repeat(40)))
    git('add', '--all')
    git('commit', '-qm', 'base')
    const base = git('rev-parse', 'HEAD')
    const event = join(repo, '.git/event.json')
    function change(paths: Entry[], removals: string[] = [], baseMove: BaseMove = 'none') {
      git('checkout', '-q', '--detach', base)
      for (const entry of paths) {
        if (Array.isArray(entry)) write(...entry)
        else write(entry, entry === 'bun.lock' ? lock(2) : 'change\n')
      }
      for (const path of removals) rmSync(join(repo, path))
      git('add', '--all')
      git('commit', '-qm', 'head', '--allow-empty')
      const head = git('rev-parse', 'HEAD')
      const parent =
        baseMove === 'none'
          ? base
          : git(
              'commit-tree',
              `${base}^{tree}`,
              ...(baseMove === 'advanced' ? ['-p', base] : []),
              '-m',
              'new main',
            )
      const merge = git('commit-tree', `${head}^{tree}`, '-p', parent, '-p', head, '-m', 'merge')
      git('checkout', '-q', '--detach', merge)
      writeFileSync(
        event,
        JSON.stringify({ pull_request: { base: { sha: base }, head: { sha: head } } }),
      )
      Object.assign(env, {
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_EVENT_PATH: event,
        GITHUB_SHA: merge,
      })
    }
    exercise(repo, env, change)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
}

function list(repo: string, env: NodeJS.ProcessEnv, mode: string) {
  return spawnSync(process.execPath, ['run', 'validate:full', '--', mode], {
    cwd: repo,
    env,
    encoding: 'utf8',
  })
}

function plan(repo: string, env: NodeJS.ProcessEnv, mode: string) {
  const result = list(repo, env, mode)
  assert.equal(result.status, 0, result.stderr)
  return JSON.parse(result.stdout)
}

fixture(
  (repo, env, change) => {
    // Both commits are valid: changing only the declaration order must still retain the full bar.
    change([[OMISSION_FILE, JSON.stringify({ version: 1, apps: ['starter-api', 'mcp-example'] })]])
    assert.deepEqual(plan(repo, env, '--coverage-plan'), [
      { id: 'coverage-1', workspaces: ['packages/core', 'apps/example-web', 'apps/fixture-web'] },
    ])
    assert.deepEqual(plan(repo, env, '--coverage-parts-plan'), [
      { id: 'apps__example-api', workspace: 'apps/example-api', count: 2, indices: [1, 2] },
      { id: 'apps__fixture-api', workspace: 'apps/fixture-api', count: 3, indices: [1, 2, 3] },
    ])
  },
  ['mcp-example', 'starter-api'],
)

fixture((repo, env, change) => {
  const productGroups = [{ id: 'coverage-1', workspaces: ['apps/fixture-web'] }]
  const productPart = {
    id: 'apps__fixture-api',
    workspace: 'apps/fixture-api',
    count: 3,
    indices: [1, 2, 3],
  }
  const fullGroups = [
    { id: 'coverage-1', workspaces: ['packages/core', 'apps/example-web', 'apps/fixture-web'] },
  ]
  const fullParts = [
    { id: 'apps__example-api', workspace: 'apps/example-api', count: 2, indices: [1, 2] },
    productPart,
  ]
  for (const path of [
    'apps/fixture-web/src/main.ts',
    'config/product/rules.json',
    'docs/product/README.md',
    'scripts/product/check.sh',
    '.github/workflows/product-check.yaml',
  ]) {
    change([path])
    assert.deepEqual(plan(repo, env, '--coverage-plan'), productGroups, path)
    assert.deepEqual(plan(repo, env, '--coverage-parts-plan'), [productPart], path)
  }

  // A marker change that keeps the Kit commit is a Product change like any other.
  change([[marker, pin('a'.repeat(40), { note: 'kept' })]])
  assert.deepEqual(plan(repo, env, '--coverage-plan'), productGroups, 'same Kit commit')
  assert.deepEqual(plan(repo, env, '--coverage-parts-plan'), [productPart], 'same Kit commit')
  // A Kit upgrade, or a marker that does not name the Kit commit, selects the full bar.
  const upgrades: [string, [string, string][], string[]][] = [
    ['Kit upgrade', [[marker, pin('b'.repeat(40))]], []],
    ['unreadable marker', [[marker, '{\n']], []],
    ['marker without a commit', [[marker, pin('main')]], []],
    ['removed marker', [], [marker]],
  ]
  for (const [description, paths, removals] of upgrades) {
    change([...paths, 'apps/fixture-web/src/main.ts'], removals)
    assert.deepEqual(plan(repo, env, '--coverage-plan'), fullGroups, description)
    assert.deepEqual(plan(repo, env, '--coverage-parts-plan'), fullParts, description)
  }
  // Behind a symlink, Git paths no longer show what a check reads.
  change([['docs/product/fixture-link.md', { link: 'README.md' }], 'apps/fixture-web/src/main.ts'])
  assert.deepEqual(plan(repo, env, '--coverage-plan'), fullGroups, 'symlink')
  assert.deepEqual(plan(repo, env, '--coverage-parts-plan'), fullParts, 'symlink')

  for (const paths of [
    [],
    ['apps/example-web/src/main.ts'],
    ['apps/notes/README.md'],
    ['bun.lock'],
    ['.dev/stack.yml'],
    ['apps/fixture-web/src/main.ts', 'bun.lock'],
  ]) {
    change(paths)
    const description = paths.join(', ') || 'empty diff'
    assert.deepEqual(plan(repo, env, '--coverage-plan'), fullGroups, description)
    assert.deepEqual(plan(repo, env, '--coverage-parts-plan'), fullParts, description)
  }

  change([], ['apps/fixture-web/package.json'])
  assert.deepEqual(plan(repo, env, '--coverage-plan'), [])
  assert.deepEqual(plan(repo, env, '--coverage-parts-plan'), [productPart])

  change(['apps/fixture-web/src/main.ts'])
  env.GITHUB_EVENT_NAME = 'push'
  assert.deepEqual(plan(repo, env, '--coverage-plan'), fullGroups)
  assert.deepEqual(plan(repo, env, '--coverage-parts-plan'), fullParts)

  change(['apps/fixture-web/src/main.ts'], [], 'advanced')
  assert.deepEqual(plan(repo, env, '--coverage-plan'), fullGroups)
  assert.deepEqual(plan(repo, env, '--coverage-parts-plan'), fullParts)
  const delivered = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH ?? '', 'utf8'))
  const tooling = spawnSync(
    'bun',
    [
      join(repo, 'scripts/kit', 'select-tooling.ts'),
      '--base',
      delivered.pull_request.base.sha,
      '--head',
      env.GITHUB_SHA ?? '',
    ],
    { cwd: repo, env, encoding: 'utf8' },
  )
  assert.equal(tooling.status, 0, tooling.stderr)
  assert.equal(
    tooling.stderr,
    `tooling lane: run (pull-request base advanced past event base ${delivered.pull_request.base.sha})\n`,
    'base advancement selects tooling without fallback',
  )

  change(['apps/fixture-web/src/main.ts'], [], 'unrelated')
  const unrelated = list(repo, env, '--coverage-plan')
  assert.notEqual(unrelated.status, 0)
  assert.match(unrelated.stderr, /pull-request payload does not match checkout and merge parents/)

  change(['apps/fixture-web/src/main.ts'])

  env.GITHUB_EVENT_NAME = 'pull_request'
  const eventPath = env.GITHUB_EVENT_PATH
  assert.ok(eventPath)
  const originalEvent = readFileSync(eventPath, 'utf8')
  const { base, head } = JSON.parse(originalEvent).pull_request
  writeFileSync(eventPath, JSON.stringify({ pull_request: { base: head, head: base } }))
  const swapped = list(repo, env, '--coverage-plan')
  assert.notEqual(swapped.status, 0)
  assert.match(swapped.stderr, /pull-request payload does not match checkout and merge parents/)
  writeFileSync(eventPath, originalEvent)

  // Real >64 MiB base inheritance.json blob: Coverage falls back to full bar instead of aborting.
  {
    const gitAt = (gitEnv: NodeJS.ProcessEnv, args: string[], input?: Buffer) => {
      const res = spawnSync('git', args, { cwd: repo, env: gitEnv, input, encoding: 'utf8' })
      assert.equal(res.status, 0, res.stderr)
      return res.stdout.trim()
    }
    const baseTree = gitAt(env, ['rev-parse', `${base.sha}^{tree}`])
    const hugeBlob = gitAt(
      env,
      ['hash-object', '-w', '--stdin'],
      Buffer.concat([
        Buffer.from(`{"upstreamCommit":"${'a'.repeat(40)}","pad":"`),
        Buffer.alloc(65 * 1024 * 1024, 0x61),
        Buffer.from('"}\n'),
      ]),
    )
    const idxEnv = { ...env, GIT_INDEX_FILE: join(repo, '.git/oversized-base-index') }
    gitAt(idxEnv, ['read-tree', baseTree])
    gitAt(idxEnv, ['update-index', '--cacheinfo', `100644,${hugeBlob},${marker}`])
    const oversizedBaseTree = gitAt(idxEnv, ['write-tree'])
    const oversizedBase = gitAt(env, ['commit-tree', oversizedBaseTree, '-m', 'oversized base pin'])
    const repairedHead = gitAt(env, [
      'commit-tree',
      `${head.sha}^{tree}`,
      '-p',
      oversizedBase,
      '-m',
      'repair oversized marker',
    ])
    const repairedMerge = gitAt(env, [
      'commit-tree',
      `${repairedHead}^{tree}`,
      '-p',
      oversizedBase,
      '-p',
      repairedHead,
      '-m',
      'merge repaired marker',
    ])
    gitAt(env, ['checkout', '-q', '--detach', repairedMerge])
    writeFileSync(
      eventPath,
      JSON.stringify({
        pull_request: { base: { sha: oversizedBase }, head: { sha: repairedHead } },
      }),
    )
    env.GITHUB_SHA = repairedMerge
    assert.deepEqual(
      plan(repo, env, '--coverage-plan'),
      fullGroups,
      'oversized >64 MiB base pin falls back to full Coverage instead of aborting',
    )
    assert.deepEqual(
      plan(repo, env, '--coverage-parts-plan'),
      fullParts,
      'oversized >64 MiB base pin keeps full Coverage partitions',
    )
    rmSync(join(repo, '.git/oversized-base-index'), { force: true })
  }

  // Invalid UTF-8 App manifest: Coverage enrollment fails closed and never narrows.
  {
    const gitAt = (...args: string[]) => {
      const res = spawnSync('git', args, { cwd: repo, env, encoding: 'utf8' })
      assert.equal(res.status, 0, res.stderr)
      return res.stdout.trim()
    }
    gitAt('checkout', '-q', '--detach', base.sha)
    writeFileSync(
      join(repo, 'apps/fixture-web/package.json'),
      Buffer.concat([
        Buffer.from('{"name":"@fixture/web","note":"'),
        Buffer.from([0xff]),
        Buffer.from('","scripts":{"typecheck":"tsc","test:coverage":"vitest"}}\n'),
      ]),
    )
    gitAt('add', '--all')
    gitAt('commit', '-qm', 'invalid utf8 manifest base')
    const badBase = gitAt('rev-parse', 'HEAD')
    mkdirSync(join(repo, 'apps/fixture-web/src'), { recursive: true })
    writeFileSync(join(repo, 'apps/fixture-web/src/main.ts'), 'export const x = 2\n')
    gitAt('add', '--all')
    gitAt('commit', '-qm', 'source only edit under invalid utf8 manifest')
    const badHead = gitAt('rev-parse', 'HEAD')
    const badMerge = gitAt(
      'commit-tree',
      `${badHead}^{tree}`,
      '-p',
      badBase,
      '-p',
      badHead,
      '-m',
      'merge bad manifest',
    )
    gitAt('checkout', '-q', '--detach', badMerge)
    writeFileSync(
      eventPath,
      JSON.stringify({ pull_request: { base: { sha: badBase }, head: { sha: badHead } } }),
    )
    env.GITHUB_SHA = badMerge
    const badResult = list(repo, env, '--coverage-plan')
    assert.notEqual(badResult.status, 0, 'invalid UTF-8 App manifest must not narrow Coverage')
    assert.match(badResult.stderr, /must be valid UTF-8/)
    change(['apps/fixture-web/src/main.ts'])
  }

  env.GITHUB_SHA = 'a'.repeat(40)
  const mismatched = list(repo, env, '--coverage-plan')
  assert.notEqual(mismatched.status, 0)
  assert.match(mismatched.stderr, /pull-request payload does not match checkout/)
  delete env.GITHUB_EVENT_PATH
  const missing = list(repo, env, '--coverage-parts-plan')
  assert.notEqual(missing.status, 0)
  assert.match(missing.stderr, /missing pull-request event payload/)
})

// The pin is read as preflight reads it, and any symlink in a tree is detected.
function kitPins() {
  for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) delete process.env[key]
  Object.assign(process.env, {
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'root-gate@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture',
    GIT_COMMITTER_EMAIL: 'root-gate@example.invalid',
  })
  const repo = mkdtempSync(join(tmpdir(), 'root-kit-pin-'))
  const git = (...args: string[]) => {
    const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  // Each tree holds exactly the given files and links.
  const tree = (files: Record<string, string | Buffer>, links: Record<string, string> = {}) => {
    for (const name of readdirSync(repo)) {
      if (name !== '.git') rmSync(join(repo, name), { recursive: true, force: true })
    }
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, path)), { recursive: true })
      writeFileSync(join(repo, path), content)
    }
    for (const [path, target] of Object.entries(links)) {
      mkdirSync(dirname(join(repo, path)), { recursive: true })
      symlinkSync(target, join(repo, path))
    }
    git('add', '--all')
    git('commit', '-qm', 'tree', '--allow-empty')
    return git('rev-parse', 'HEAD')
  }
  try {
    git('init', '-q')
    const sha = 'a'.repeat(40)
    const kit = tree({ 'README.md': 'kit\n' })
    const plain = tree({ [marker]: pin(sha), 'apps/web/package.json': '{}' })
    const padded = tree({ [marker]: pin(` ${sha.toUpperCase()} `), 'apps/web/package.json': '{}' })
    const dirMarker = tree({ [`${marker}/child.json`]: pin(sha), 'apps/web/package.json': '{}' })
    const dirManifest = tree({
      [marker]: pin(sha),
      [['apps', 'web', 'package.json', 'child.json'].join('/')]: '{}',
    })
    const invalidUtf8Manifest = tree({
      [marker]: pin(sha),
      'apps/web/package.json': Buffer.concat([
        Buffer.from('{"name":"@product/web","note":"'),
        Buffer.from([0xff]),
        Buffer.from('"}\n'),
      ]),
    })
    const invalidUtf8Marker = tree({
      [marker]: Buffer.concat([
        Buffer.from(`{"upstreamCommit":"${sha}","note":"`),
        Buffer.from([0xff]),
        Buffer.from('"}\n'),
      ]),
      'apps/web/package.json': '{}',
    })
    const linkedMarker = tree(
      { 'real/inheritance.json': pin(sha) },
      { 'config/product': '../real' },
    )
    const linkedManifest = tree(
      { [marker]: pin(sha), 'apps/web/manifest.json': '{}' },
      { 'apps/web/package.json': 'manifest.json' },
    )
    assert.equal(kitUpgraded(repo, kit, kit), false, 'no marker on either side')
    assert.equal(kitUpgraded(repo, plain, padded), false, 'padded uppercase pin')
    assert.equal(kitUpgraded(repo, plain, linkedMarker), true, 'marker hidden by a link')
    assert.equal(
      readCommittedBlob(repo, dirMarker, marker),
      null,
      'directory at marker returns null',
    )
    assert.equal(kitUpgraded(repo, plain, dirMarker), true, 'directory at marker forces upgrade')
    assert.equal(
      kitUpgraded(repo, dirMarker, dirMarker),
      true,
      'directory at marker on both sides stays invalid',
    )
    assert.equal(
      readCommittedBlob(repo, invalidUtf8Marker, marker),
      null,
      'invalid UTF-8 blob at marker returns null',
    )
    assert.equal(
      kitUpgraded(repo, plain, invalidUtf8Marker),
      true,
      'invalid UTF-8 marker forces upgrade',
    )
    assert.equal(
      hasAppManifestAt(repo, dirManifest, 'apps/web'),
      false,
      'directory at apps/web/package.json is not a manifest',
    )
    assert.equal(
      hasAppManifestAt(repo, invalidUtf8Manifest, 'apps/web'),
      false,
      'invalid UTF-8 apps/web/package.json is not valid ownership evidence',
    )
    const missingRev = 'f'.repeat(40)
    assert.equal(
      readCommittedBlob(repo, missingRev, marker),
      null,
      'unavailable revision returns null instead of throwing',
    )
    assert.equal(
      hasAppManifestAt(repo, missingRev, 'apps/web'),
      false,
      'unavailable revision returns false from hasAppManifestAt without throwing',
    )
    assert.equal(
      readCommittedBlob(repo, plain, marker, 8),
      null,
      'oversized blob exceeding maxBytes returns null instead of throwing',
    )
    const hugeHash = spawnSync('git', ['hash-object', '-w', '--stdin'], {
      cwd: repo,
      input: Buffer.concat([
        Buffer.from(`{"upstreamCommit":"${sha}","pad":"`),
        Buffer.alloc(65 * 1024 * 1024, 0x61),
        Buffer.from('"}\n'),
      ]),
      encoding: 'utf8',
    })
    assert.equal(hugeHash.status, 0, hugeHash.stderr)
    const idxEnv = { ...process.env, GIT_INDEX_FILE: join(repo, '.git/oversized-pin-index') }
    const gitIdx = (...args: string[]) => {
      const r = spawnSync('git', args, { cwd: repo, env: idxEnv, encoding: 'utf8' })
      assert.equal(r.status, 0, r.stderr)
      return r.stdout.trim()
    }
    gitIdx('read-tree', `${plain}^{tree}`)
    gitIdx('update-index', '--cacheinfo', `100644,${hugeHash.stdout.trim()},${marker}`)
    const oversizedPinCommit = git('commit-tree', gitIdx('write-tree'), '-m', 'oversized pin')
    assert.equal(
      readCommittedBlob(repo, oversizedPinCommit, marker),
      null,
      'real >64 MiB committed blob returns null under default cap',
    )
    assert.equal(
      kitUpgraded(repo, oversizedPinCommit, plain),
      true,
      'real >64 MiB base pin triggers kitUpgraded fallback',
    )
    assert.equal(
      keepsFullSelection(repo, oversizedPinCommit, plain),
      true,
      'real >64 MiB base pin keeps full selection',
    )
    assert.equal(hasSymlink(repo, plain), false, 'tree without a link')
    assert.equal(hasSymlink(repo, linkedMarker), true, 'linked directory')
    assert.equal(hasSymlink(repo, linkedManifest), true, 'linked file')
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
}
kitPins()

type ProofWorkflow = {
  on: {
    push: { branches: string[] }
    pull_request: { types: string[]; paths: string[] }
    workflow_dispatch?: object
  }
  jobs: Record<'preflight' | 'proof', Job>
}
type AppWorkflow = { jobs: Record<'merge', Job> }
const kitRepository = 'go-silex/unkillable-kit'
const checkout = join(import.meta.dirname, '../..')

function readWorkflow<T>(root: string, name: string): T {
  return Bun.YAML.parse(readFileSync(join(root, '.github/workflows', name), 'utf8')) as T
}

function assertPartitionProof(workflow: ProofWorkflow, app: AppWorkflow) {
  const { preflight, proof } = workflow.jobs
  assert.deepEqual(
    workflow.on,
    {
      push: { branches: ['main'] },
      pull_request: {
        types: ['opened', 'synchronize', 'reopened', 'ready_for_review'],
        paths: [
          '.github/workflows/coverage-app.yml',
          '.github/workflows/coverage-app-proof.yml',
          'scripts/kit/root-gate-parts.ts',
        ],
      },
      workflow_dispatch: {},
    },
    'proof triggers',
  )
  for (const [repository, event, draft, expected] of [
    [kitRepository, 'push', false, true],
    [kitRepository, 'workflow_dispatch', false, true],
    [kitRepository, 'pull_request', false, true],
    [kitRepository, 'pull_request', true, false],
    ['other/product', 'push', false, false],
  ] as const) {
    const github = { repository, event_name: event, event: { pull_request: { draft } } }
    assert.equal(
      evaluate(`!!(${preflight.if ?? 'true'})`, { github }, true),
      String(expected),
      `proof condition: ${repository} ${event} draft=${draft}`,
    )
  }
  assert.equal(proof.uses, './.github/workflows/coverage-app.yml', 'proof workflow')
  assert.deepEqual(
    proof.with,
    { workspace: 'apps/mcp-example', count: 2, indices: '[1,2]', proof: true },
    'proof partition inputs',
  )
  assert.equal(
    coverageReceiptName(app.jobs.merge, 'apps/mcp-example', true),
    'proof-coverage-123-1-merge-apps__mcp-example',
    'proof receipt separation',
  )
  assertProofInstallRequiresProvenance(proof, preflight)
}

function assertProofInstallRequiresProvenance(proof: Job, preflight: Job) {
  const check = preflight.steps?.find((step) => step.name === 'Check lock registry provenance')
  assert.ok(check?.run, 'provenance step')
  assert.equal(check.if, undefined, 'provenance step must be unconditional')
  // GitHub would start the install after a tolerated failure.
  for (const item of [check, preflight]) {
    assert.equal(item['continue-on-error'], undefined, 'provenance failure must block')
  }
  const root = mkdtempSync(join(tmpdir(), 'coverage-proof-preflight-'))
  try {
    mkdirSync(join(root, 'config/kit'), { recursive: true })
    copyFileSync(
      join(checkout, 'config/kit/lock-policy.json'),
      join(root, 'config/kit/lock-policy.json'),
    )
    writeFileSync(join(root, 'package.json'), '{"trustedDependencies":[]}\n')
    writeFileSync(join(root, 'bun.lock'), '{"lockfileVersion":99}\n')
    const result = spawnSync('bash', ['-e', '-c', check.run], {
      cwd: checkout,
      env: { ...process.env, LOCK_PROVENANCE_ROOT: root },
      encoding: 'utf8',
    })
    assert.equal(result.status, 1, 'provenance step must refuse a bad lock')
    assert.match(result.stderr, /lock-provenance:.*lockfileVersion/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  for (const [result, expected] of [
    ['failure', false],
    ['success', true],
  ] as const) {
    assert.equal(
      enabled(proof, 'pull_request', { preflight: result }),
      expected,
      `proof install after provenance ${result}`,
    )
  }
}

/** Only a classified Product skips the proof; a Kit tree without the file fails. */
function partitionProof(root: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (hasProductMarker(root) && resolveTreeIdentity({ root, env }).mode === 'product') return false
  assertPartitionProof(
    readWorkflow(root, 'coverage-app-proof.yml'),
    readWorkflow(root, 'coverage-app.yml'),
  )
  return true
}

function missingProof() {
  const root = mkdtempSync(join(tmpdir(), 'coverage-proof-missing-'))
  const env = { ...process.env, GITHUB_REPOSITORY: 'example/product' }
  try {
    for (const dir of ['config/kit', 'config/product']) {
      mkdirSync(join(root, dir), { recursive: true })
    }
    const zones = 'config/kit/zero-edit-zones.json'
    copyFileSync(join(checkout, zones), join(root, zones))
    assert.throws(() => partitionProof(root, env), /ENOENT.*coverage-app-proof\.yml/)
    writeFileSync(join(root, marker), pin('a'.repeat(40)))
    assert.equal(partitionProof(root, env), false, 'a Product does not need the proof')
    assert.throws(
      () => partitionProof(root, { ...env, GITHUB_REPOSITORY: kitRepository }),
      /inheritance marker present on kit-allowlisted origin/,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function brokenProofs() {
  type Break = (proof: ProofWorkflow, app: AppWorkflow) => void
  const breaks: [RegExp, Break][] = [
    [/proof triggers/, ({ on }) => on.push.branches.push('staging')],
    [/proof triggers/, ({ on }) => on.pull_request.types.pop()],
    [/proof triggers/, ({ on }) => on.pull_request.paths.pop()],
    [/proof triggers/, ({ on }) => delete on.workflow_dispatch],
    [
      /proof condition: other\/product/,
      ({ jobs }) => {
        jobs.preflight.if =
          "github.event_name != 'pull_request' || !github.event.pull_request.draft"
      },
    ],
    [
      /proof condition: .* draft=true/,
      ({ jobs }) => {
        jobs.preflight.if = `github.repository == '${kitRepository}'`
      },
    ],
    [/proof partition inputs/, ({ jobs }) => Object.assign(jobs.proof.with ?? {}, { count: 3 })],
    [
      /proof partition inputs/,
      ({ jobs }) => Object.assign(jobs.proof.with ?? {}, { proof: false }),
    ],
    [
      /proof receipt separation/,
      (_, { jobs }) => {
        for (const step of jobs.merge.steps ?? []) {
          if (step.with?.path?.endsWith('/root-receipts')) step.with.name = 'root-coverage'
        }
      },
    ],
    [
      /provenance step must refuse a bad lock/,
      ({ jobs }) => {
        for (const step of jobs.preflight.steps ?? []) if (step.run) step.run = 'true'
      },
    ],
    [
      /provenance failure must block/,
      ({ jobs }) => {
        for (const step of jobs.preflight.steps ?? []) step['continue-on-error'] = true
      },
    ],
    [
      /provenance failure must block/,
      ({ jobs }) => {
        jobs.preflight['continue-on-error'] = true
      },
    ],
    [/proof install after provenance failure/, ({ jobs }) => delete jobs.proof.needs],
    [
      /proof install after provenance failure/,
      ({ jobs }) => {
        jobs.proof.if = 'always()'
      },
    ],
  ]
  for (const [expected, change] of breaks) {
    const proof = readWorkflow<ProofWorkflow>(checkout, 'coverage-app-proof.yml')
    const app = readWorkflow<AppWorkflow>(checkout, 'coverage-app.yml')
    change(proof, app)
    assert.throws(() => assertPartitionProof(proof, app), expected)
  }
}

missingProof()
if (partitionProof(checkout)) brokenProofs()
console.log('PR coverage selection fixtures passed')
