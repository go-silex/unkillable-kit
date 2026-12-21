// Hermetic self-test for the Kit/Product split of `doc:check` and `adr:index` (ADR-0034 D3).
// Runs the package.json commands in fixture trees; no network.
import assert from 'node:assert/strict'
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { hermeticGitEnv } from './lib/hermetic-git.ts'
import { copyLoader, copyTooling, declareOmission } from './lib/omission-fixture.ts'
import { createSuite, run, tempDir } from './lib/self-test'

const kitRoot = resolve(import.meta.dir, '../..')
const suite = createSuite('doc:check split self-test')
const tmp = tempDir('doc-check.')
const { scripts } = JSON.parse(readFileSync(join(kitRoot, 'package.json'), 'utf8')) as {
  scripts: Record<string, string>
}
const env = hermeticGitEnv()
delete env.GITHUB_REPOSITORY
// The commands of `doc:check:kit`, in order.
const probed = [
  'scripts/kit/check-adr-frontmatter.ts',
  'scripts/kit/check-qualified-refs.ts',
  'scripts/kit/release-prepare.ts',
]
const copied = [
  'config/kit/bunfig.gates.toml',
  'scripts/kit/kit-only.ts',
  'scripts/kit/check-doc-hygiene.ts',
  'scripts/kit/lib/bare-issue-ref.ts',
  'scripts/kit/lib/kit-schema-input.ts',
  ...probed,
]
const stack = '.dev/stack.yml'
const inheritance = 'config/product/inheritance.json'
const adr = 'docs/kit/architecture/adr/0001-probe.md'
const adrIndex = 'docs/kit/architecture/index.md'
const frontmatter = '---\ntitle: Probe\nstatus: accepted\nnormative: true\naxial: true\n'

function write(tree: string, path: string, text: string) {
  mkdirSync(dirname(join(tree, path)), { recursive: true })
  writeFileSync(join(tree, path), text)
}

function git(tree: string, ...args: string[]): string {
  const result = run(
    'git',
    ['-c', 'user.name=Doc Fixture', '-c', 'user.email=docs@example.test', ...args],
    { cwd: tree, env },
  )
  assert.equal(result.code, 0, result.stdout + result.stderr)
  return result.stdout.trim()
}

function bunRun(tree: string, script: string) {
  return run('bun', ['run', script], { cwd: tree, env, mergeOutput: true })
}

function writeKit(tree: string) {
  copyLoader(kitRoot, tree)
  copyTooling(kitRoot, tree, copied)
  const pick = ['doc:check', 'doc:check:kit', 'adr:index']
  write(
    tree,
    'package.json',
    JSON.stringify({
      private: true,
      scripts: Object.fromEntries(pick.map((k) => [k, scripts[k]])),
    }),
  )
  write(
    tree,
    'config/kit/zero-edit-zones.json',
    JSON.stringify({
      version: 1,
      kit_origin_allowlist: ['go-silex/unkillable-kit'],
      protected_prefixes: ['apps/example-api/', 'apps/starter-web/', 'scripts/kit/'],
      omittable_apps: ['starter-web'],
    }),
  )
  for (const app of ['example-api', 'starter-web'])
    write(tree, `apps/${app}/package.json`, JSON.stringify({ name: app }))
  write(tree, 'apps/starter-web/guide.md', '# Guide\n')
  write(
    tree,
    stack,
    'schema_version: "1.0"\nrelease:\n  component: fixture-kit\ndocs:\n  path: docs/kit\n' +
      'standards:\n  agent_entry: AGENTS.md\n  testing: docs/kit/testing.md\n',
  )
  write(tree, 'AGENTS.md', '# Agents\n\nSee the [Kit index](docs/kit/README.md).\n')
  write(tree, 'README.md', '# Fixture\n\n[Starter guide](apps/starter-web/guide.md)\n')
  write(
    tree,
    'docs/kit/README.md',
    '# Kit\n\n- [Testing](testing.md)\n- [ADRs](architecture/index.md)\n',
  )
  write(tree, 'docs/kit/testing.md', '# Testing\n')
  write(tree, adrIndex, '# Decisions\n\n<!-- ADR-INDEX:START -->\n<!-- ADR-INDEX:END -->\n')
  write(tree, adr, `${frontmatter}summary: Probe\n---\n\n# Probe\n`)
  write(tree, 'CHANGELOG.md', '# Changelog\n\n## Unreleased\n\n- Probe.\n')
  git(tree, 'init', '-q')
  git(tree, 'remote', 'add', 'origin', 'https://github.com/go-silex/unkillable-kit.git')
  const index = bunRun(tree, 'adr:index')
  assert.equal(index.code, 0, index.stdout)
  git(tree, 'add', '-A')
  git(tree, 'commit', '-qm', 'Kit fixture')
}

type Case = [name: string, mutate: (tree: string) => void, code: number, ...marks: string[]]
const appendTo = (path: string, text: string) => (tree: string) =>
  appendFileSync(join(tree, path), text)
const writeTo = (path: string, text: string) => (tree: string) => write(tree, path, text)
const bare = 'See issue \u002342.\n'
const notes = 'docs/product/notes.md'
const commonCases: Case[] = [
  ['broken link fails', appendTo('README.md', '[x](nope.md)\n'), 1, 'link: nope.md'],
  ['no AGENTS.md fails', (t) => unlinkSync(join(t, 'AGENTS.md')), 1, 'Markdown file is missing'],
  ['no README.md fails', (t) => unlinkSync(join(t, 'README.md')), 1, 'README.md:1: required'],
  ['unindexed Kit doc fails', writeTo('docs/kit/orphan.md', '# O\n'), 1, 'not referenced by'],
  ['missing standard fails', appendTo(stack, '  absent: absent.md\n'), 1, 'absent target'],
]

/** Runs `doc:check` after each mutation, then restores the committed fixture. */
function assertCases(kind: string, tree: string, cases: Case[]) {
  for (const [name, mutate, code, ...marks] of cases) {
    suite.test(`${kind}: ${name}`, () => {
      try {
        mutate(tree)
        const result = bunRun(tree, 'doc:check')
        assert.equal(result.code, code, result.stdout)
        for (const mark of marks) assert.ok(result.stdout.includes(mark), result.stdout)
      } finally {
        git(tree, 'checkout', '-q', '--', '.')
        git(tree, 'clean', '-fdq')
      }
    })
  }
}

/** Replaces the Kit-only commands with probes that record their start, then restores them. */
function probeKitOnly(tree: string, check: (started: string) => void) {
  const sentinel = join(tree, 'kit-only-started')
  for (const path of probed) {
    write(
      tree,
      path,
      `require('node:fs').appendFileSync(${JSON.stringify(sentinel)}, '${path}\\n')\n`,
    )
  }
  try {
    check(sentinel)
  } finally {
    git(tree, 'checkout', '-q', '--', '.')
    rmSync(sentinel, { force: true })
  }
}

function productTree(name: string, kit: string) {
  const tree = join(tmp, name)
  cpSync(kit, tree, { recursive: true })
  git(tree, 'remote', 'set-url', 'origin', 'https://github.com/fixture/product.git')
  // Kit-only rule violations: any Kit-only command that starts fails doc:check.
  write(tree, notes, bare)
  write(tree, adr, `${frontmatter}summary: Stale\n---\n\n# Probe\n`)
  write(tree, 'CHANGELOG.md', 'not a changelog\n')
  return tree
}

function commit(tree: string, message: string) {
  git(tree, 'add', '-A')
  git(tree, 'commit', '-qm', message)
}

try {
  const kit = join(tmp, 'kit')
  writeKit(kit)
  const kitCommit = git(kit, 'rev-parse', 'HEAD')
  const kitIndex = readFileSync(join(kit, adrIndex), 'utf8')
  const marker = JSON.stringify({ upstreamCommit: kitCommit })
  const fork = (t: string) => {
    git(t, 'remote', 'set-url', 'origin', 'https://github.com/fork/kit')
    write(t, notes, bare)
  }
  assertCases('Kit', kit, [
    ['clean tree passes', () => {}, 0, 'check-qualified-refs: OK', 'CHANGELOG grammar OK'],
    ...commonCases,
    ['bare #N fails', writeTo(notes, bare), 1, `${notes}:1: bare issue reference`],
    ['invalid ADR frontmatter fails', writeTo(adr, '# None\n'), 1, 'missing frontmatter'],
    ['stale ADR index fails', writeTo(adr, `${frontmatter}summary: New\n---\n`), 1, 'is stale'],
    ['CHANGELOG grammar fails', writeTo('CHANGELOG.md', '# Changelog\n'), 1, '## Unreleased'],
    ['marker on a Kit origin fails', writeTo(inheritance, marker), 1, 'kit-allowlisted origin'],
    // Last Kit case: the next test restores the origin.
    ['fork without marker runs Kit-only rules', fork, 1, `${notes}:1: bare issue reference`],
  ])
  suite.test('Kit: every Kit-only command starts', () => {
    git(kit, 'remote', 'set-url', 'origin', 'https://github.com/go-silex/unkillable-kit.git')
    probeKitOnly(kit, (sentinel) => {
      const check = bunRun(kit, 'doc:check')
      assert.equal(check.code, 0, check.stdout)
      assert.equal(readFileSync(sentinel, 'utf8'), probed.map((path) => `${path}\n`).join(''))
    })
  })
  suite.test('Kit: a changed released CHANGELOG section fails', () => {
    const released = join(tmp, 'kit-released')
    cpSync(kit, released, { recursive: true })
    const section = '# Changelog\n\n## Unreleased\n\n## fixture-kit/v0.1.0 — 2026-01-01\n\n'
    write(released, 'CHANGELOG.md', `${section}- Shipped.\n`)
    commit(released, 'Release')
    git(released, 'tag', 'fixture-kit/v0.1.0')
    write(released, 'CHANGELOG.md', `${section}- Rewritten.\n`)
    const result = bunRun(released, 'doc:check')
    assert.equal(result.code, 1, result.stdout)
    assert.match(result.stdout, /differs from tag fixture-kit\/v0\.1\.0/)
  })

  const product = productTree('product', kit)
  declareOmission(product, kitCommit, ['starter-web'])
  commit(product, 'Product omits starter-web')
  const notRun = 'run doc:check:kit\n'
  const omitted = 'omitted Kit App starter-web'
  const missing = 'apps/starter-web/x.md'
  assertCases('Product', product, [
    ['Kit-only rules are not run', () => {}, 0, omitted, 'kit-only: Product tree', notRun],
    ...commonCases,
    ['missing omitted App target fails', appendTo('README.md', `[x](${missing})\n`), 1, missing],
  ])
  suite.test('Product: no Kit-only command, release-prepare or ADR index write starts', () => {
    probeKitOnly(product, (sentinel) => {
      const check = bunRun(product, 'doc:check')
      const index = bunRun(product, 'adr:index')
      assert.equal(check.code, 0, check.stdout)
      assert.equal(index.code, 0, index.stdout)
      assert.match(index.stdout, /kit-only: Product tree; not run: bun .*--write/)
      assert.ok(!existsSync(sentinel), 'a Kit-only command started')
      assert.equal(readFileSync(join(product, adrIndex), 'utf8'), kitIndex)
    })
  })
  suite.test('Product: an unreadable marker is not an absent one', () => {
    probeKitOnly(product, (sentinel) => {
      // A self-referencing link stays unreadable for every user, root included.
      unlinkSync(join(product, inheritance))
      symlinkSync('inheritance.json', join(product, inheritance))
      for (const script of ['adr:index', 'doc:check']) {
        const result = bunRun(product, script)
        assert.equal(result.code, 1, result.stdout)
        assert.match(result.stdout, /cannot read inheritance: .*ELOOP/)
      }
      assert.ok(!existsSync(sentinel), 'a Kit-only command started')
      assert.equal(readFileSync(join(product, adrIndex), 'utf8'), kitIndex)
    })
  })

  const plain = productTree('product-without-omission', kit)
  write(plain, inheritance, marker)
  commit(plain, 'Product without omission')
  assertCases('Product without omission', plain, [
    ['Kit-only rules are not run', () => {}, 0, 'kit-only: Product tree', notRun],
    commonCases[0],
  ])

  await suite.finish()
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
