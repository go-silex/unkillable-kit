// Hermetic self-test for check-doc-hygiene.ts. Fixtures only; no network.
import assert from 'node:assert/strict'
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { createGateLaunch } from './lib/gate-launch'
import { hermeticGitEnv } from './lib/hermetic-git.ts'
import { declareOmission } from './lib/omission-fixture.ts'
import { createSuite, run, tempDir } from './lib/self-test'

const kitRoot = resolve(import.meta.dir, '../..')
const scanner = join(kitRoot, 'scripts/kit/check-doc-hygiene.ts')
const gate = createGateLaunch(kitRoot, scanner)
const suite = createSuite('doc hygiene self-test')
const index = 'docs/kit/README.md'
const ok = 'check-doc-hygiene: OK'
const brokenLink = 'README.md:5: broken internal link: missing.md'
const gitEnv = hermeticGitEnv()

function assertCase(name: string, expected: number, tree: string, marker: string, flag?: string) {
  suite.test(name, () => {
    const { code, stdout } = run('bun', [...gate.flags, scanner, ...(flag ? [flag] : [])], {
      env: { ...gitEnv, DOC_HYGIENE_ROOT: tree },
      mergeOutput: true,
    })
    assert.equal(code, expected, stdout)
    assert.ok(stdout.includes(marker), `expected ${marker} in:\n${stdout}`)
  })
}

function writeBase(tree: string) {
  for (const dir of ['.dev', 'docs/kit', 'config/kit'])
    mkdirSync(join(tree, dir), { recursive: true })
  writeFileSync(
    join(tree, 'config/kit/zero-edit-zones.json'),
    '{"version":1,"protected_prefixes":["apps/example-api/","apps/starter-web/"],"omittable_apps":["starter-web"]}\n',
  )
  writeFileSync(join(tree, 'package.json'), '{}\n')
  for (const app of ['example-api', 'starter-web']) {
    const dir = join(tree, 'apps', app)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: app }))
  }
  writeFileSync(
    join(tree, '.dev/stack.yml'),
    `schema_version: "1.0"
docs:
  path: docs/kit
standards:
  testing: docs/kit/testing.md
  agent_entry: AGENTS.md
  agents: AGENTS.md
  contributing: README.md
`,
  )
  writeFileSync(
    join(tree, 'AGENTS.md'),
    `# Agents

See the [kit index](docs/kit/README.md) and [testing](docs/kit/testing.md).
`,
  )
  writeFileSync(
    join(tree, 'README.md'),
    `# Fixture

See the [kit index](docs/kit/README.md).
`,
  )
  writeFileSync(
    join(tree, index),
    `# Kit documentation

- [Testing](testing.md)
`,
  )
  writeFileSync(
    join(tree, 'docs/kit/testing.md'),
    `# Testing

Back to the [index](README.md#kit-documentation).
[External](https://example.test) [mail](mailto:test@example.test) [anchor](#testing)
[home](~/notes.md) [placeholder](<DOC_PATH>) [later](...)

\`\`\`md
[example only](missing-in-fence.md)
\`\`\`
`,
  )
}

const tmp = tempDir('doc-hygiene.')
const base = join(tmp, 'base')

function fixture(dir: string) {
  const tree = join(tmp, dir)
  cpSync(base, tree, { recursive: true })
  return tree
}

function git(tree: string, ...args: string[]): string {
  const { code, stdout, stderr } = run(
    'git',
    ['-c', 'user.name=Doc Fixture', '-c', 'user.email=docs@example.test', ...args],
    { cwd: tree, env: gitEnv },
  )
  assert.equal(code, 0, stdout + stderr)
  return stdout.trim()
}

function checkOmittedLinks(tree: string): void {
  writeFileSync(join(tree, 'apps/starter-web/quick start.md'), '# Quick start\n')
  const carriedGuide = 'apps/example-api/kit-guide.md'
  writeFileSync(join(tree, carriedGuide), '# Kit guide\n')
  git(tree, 'init', '-q')
  git(tree, 'add', '-A')
  git(tree, 'commit', '-qm', 'Kit fixture')
  declareOmission(tree, git(tree, 'rev-parse', 'HEAD'), ['starter-web'])
  unlinkSync(join(tree, carriedGuide))
  git(tree, 'add', '-A')
  git(tree, 'commit', '-qm', 'Product omits starter-web')

  const readme = join(tree, 'README.md')
  appendFileSync(readme, '[Guide](apps/starter-web/quick%20start.md#quick-start)\n')
  appendFileSync(
    readme,
    '[Directory](apps/starter-web/) [Carried](apps/example-api/package.json)\n',
  )
  assertCase(
    'Kit links to omitted files and directories use inherited tree',
    0,
    tree,
    'omitted Kit App starter-web',
  )

  const inheritedLink = '[Typo](../../apps/starter-web/missing.md)\n'
  appendFileSync(join(tree, index), inheritedLink)
  assertCase(
    'missing inherited link is broken',
    1,
    tree,
    'broken internal link: ../../apps/starter-web/missing.md',
  )
  writeFileSync(
    join(tree, index),
    readFileSync(join(tree, index), 'utf8').replace(inheritedLink, ''),
  )
  appendFileSync(readme, `[Missing carried path](${carriedGuide})\n`)
  assertCase(
    'missing carried link is broken in a Product with omissions',
    1,
    tree,
    `broken internal link: ${carriedGuide}`,
  )
}

try {
  writeBase(base)
  assertCase('valid documentation tree', 0, base, ok)
  assertCase(
    'unknown argument is rejected',
    1,
    base,
    'Usage: check-doc-hygiene.ts',
    '--init-baseline',
  )

  const broken = fixture('broken-link')
  appendFileSync(join(broken, 'README.md'), '\n[Broken](missing.md)\n')
  assertCase('broken internal link', 1, broken, brokenLink)
  checkOmittedLinks(fixture('mixed-omission'))

  const standard = fixture('missing-standard')
  appendFileSync(join(standard, '.dev/stack.yml'), '  absent: docs/kit/absent.md\n')
  assertCase('missing standard target', 1, standard, 'absent target does not exist')

  const orphan = fixture('orphan')
  writeFileSync(join(orphan, 'docs/kit/orphan.md'), '# Orphan\n')
  assertCase(
    'documentation not indexed',
    1,
    orphan,
    'document is not referenced by docs/kit/README.md',
  )

  // The ADR index is the sole ADR list: an ADR it links needs no Kit index entry.
  const adrs = fixture('adr-index')
  mkdirSync(join(adrs, 'docs/kit/architecture/adr'), { recursive: true })
  writeFileSync(join(adrs, 'docs/kit/architecture/adr/0001-probe.md'), '# Probe\n')
  writeFileSync(
    join(adrs, 'docs/kit/architecture/index.md'),
    '# Decisions\n\n[Probe](adr/0001-probe.md)\n',
  )
  appendFileSync(join(adrs, index), '- [Decisions](architecture/index.md)\n')
  assertCase('ADR indexed only by the ADR index', 0, adrs, ok)
  unlinkSync(join(adrs, 'docs/kit/architecture/index.md'))
  appendFileSync(join(adrs, index), '- [Probe](architecture/adr/0001-probe.md)\n')
  assertCase(
    'dangling ADR index link fails',
    1,
    adrs,
    'broken internal link: architecture/index.md',
  )

  // Contributor entrypoints and the issue-tracker contract are link-checked too.
  const agents = fixture('agents-docs')
  mkdirSync(join(agents, 'docs/agents'), { recursive: true })
  writeFileSync(join(agents, 'docs/agents/issue-tracker.md'), '[Gone](../kit/gone.md)\n')
  assertCase('broken link in docs/agents', 1, agents, 'broken internal link: ../kit/gone.md')
  const contributing = fixture('contributing')
  writeFileSync(join(contributing, 'CONTRIBUTING.md'), '[Gone](docs/kit/gone.md)\n')
  assertCase('broken link in CONTRIBUTING.md', 1, contributing, 'CONTRIBUTING.md:1')

  // Prose size is not gated: long lines and large files pass.
  const size = fixture('size')
  const large = join(size, 'docs/kit/large.md')
  writeFileSync(large, `${'0'.repeat(500)}\n`.repeat(150))
  appendFileSync(join(size, index), '- [Large](large.md)\n')
  assertCase('long lines and large files accepted', 0, size, ok)

  // A cwd .env or bunfig preload re-points the root unless the package.json flags close it.
  gate.assertLaunch(suite, tmp, 'DOC_HYGIENE_ROOT', broken, brokenLink)
  await suite.finish()
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
