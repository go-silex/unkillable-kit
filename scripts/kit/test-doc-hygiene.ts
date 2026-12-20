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
const baseline = 'config/kit/doc-hygiene-baseline.json'
const index = 'docs/kit/README.md'
const ok = 'check-doc-hygiene: OK'
const violation = 'new documentation budget violation'
const stale = 'stale documentation budget baseline'
const worsened = 'documentation budget worsened'
const brokenLink = 'README.md:5: broken internal link: missing.md'
const init = '--init-baseline'
const regenerate = '--regenerate-baseline'
const gitEnv = hermeticGitEnv()
const line = (bytes: number) => `${'0'.repeat(bytes)}\n`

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

function baselineUnchanged(name: string, file: string, expected: Buffer) {
  try {
    assert.deepEqual(readFileSync(file), expected)
  } catch (error) {
    suite.report(name, false, error)
  }
}

function writeBase(tree: string) {
  for (const dir of ['.dev', 'docs/kit', 'config/kit'])
    mkdirSync(join(tree, dir), { recursive: true })
  writeFileSync(join(tree, baseline), '{}\n')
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
  const malformed = fixture('malformed-baseline')
  writeFileSync(
    join(malformed, baseline),
    '{"README.md":{"overLimitLines":-1,"maxLineBytes":1,"fileBytes":1}}\n',
  )
  assertCase('invalid baseline fails closed', 1, malformed, 'cannot read baseline')

  assertCase('valid documentation tree', 0, base, ok)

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

  // Limits count UTF-8 bytes, including fenced and reference lines; the newline
  // is part of file size but not line length. No line exemptions.
  const budget = fixture('budget')
  const budgetReadme = join(budget, 'README.md')
  const budgetBaseline = join(budget, baseline)
  writeFileSync(budgetReadme, line(400))
  assertCase('400-byte line accepted', 0, budget, ok)
  writeFileSync(budgetReadme, line(401))
  assertCase('new long line in clean file', 1, budget, violation)
  writeFileSync(budgetReadme, '0'.repeat(401))
  assertCase('unterminated long line counts', 1, budget, violation)
  writeFileSync(budgetReadme, `\`\`\`text\n${line(401)}\`\`\`\n`)
  assertCase('fenced long line counts', 1, budget, violation)
  writeFileSync(budgetReadme, `[ref]: https://example.test/${line(400)}`)
  assertCase('link reference long line counts', 1, budget, violation)
  writeFileSync(budgetReadme, `${'x'.repeat(200)}${'é'.repeat(100)}\n`)
  assertCase('400-byte multibyte line accepted', 0, budget, ok)
  writeFileSync(budgetReadme, `${'é'.repeat(201)}\n`)
  assertCase('multibyte line exceeds budget', 1, budget, violation)

  unlinkSync(budgetBaseline)
  assertCase(
    'regeneration requires an existing baseline',
    1,
    budget,
    'cannot read baseline',
    regenerate,
  )
  assertCase('initial baseline construction', 0, budget, ok, init)
  assertCase(
    'initial baseline cannot overwrite',
    1,
    budget,
    'initial baseline already exists',
    init,
  )
  const originalBaseline = readFileSync(budgetBaseline)
  appendFileSync(budgetReadme, line(401))
  assertCase('new long line in baselined file', 1, budget, 'overLimitLines')
  assertCase('regeneration refuses increase', 1, budget, worsened, regenerate)
  baselineUnchanged('refused regeneration changed baseline', budgetBaseline, originalBaseline)

  const growth = fixture('growth')
  const growthReadme = join(growth, 'README.md')
  writeFileSync(growthReadme, line(401).repeat(2))
  unlinkSync(join(growth, baseline))
  assertCase('construct growth baseline', 0, growth, ok, init)
  appendFileSync(growthReadme, 'small\n')
  assertCase('baselined file grows', 1, growth, 'fileBytes')
  writeFileSync(growthReadme, line(402))
  assertCase('mixed improvement and worsening refused', 1, growth, worsened, regenerate)
  writeFileSync(growthReadme, line(400) + line(401))
  assertCase('lower metrics make baseline stale', 1, growth, stale)
  assertCase('regeneration lowers metrics', 0, growth, ok, regenerate)
  writeFileSync(growthReadme, line(400))
  assertCase('improvement makes baseline stale', 1, growth, stale)
  assertCase('regeneration drops improvement', 0, growth, ok, regenerate)
  assertCase('regenerated baseline is current', 0, growth, ok)

  // An improvement must not launder a new violating file into the baseline.
  const newFile = fixture('new-during-regen')
  const newFileBaseline = join(newFile, baseline)
  writeFileSync(join(newFile, 'README.md'), line(401))
  unlinkSync(newFileBaseline)
  assertCase('construct new-file baseline', 0, newFile, ok, init)
  const originalNewFileBaseline = readFileSync(newFileBaseline)
  writeFileSync(join(newFile, 'README.md'), line(400))
  writeFileSync(join(newFile, 'docs/kit/new.md'), line(500))
  appendFileSync(join(newFile, index), '- [New](new.md)\n')
  assertCase(
    'regeneration rejects new violation with improvement',
    1,
    newFile,
    violation,
    regenerate,
  )
  baselineUnchanged('new violation changed baseline', newFileBaseline, originalNewFileBaseline)

  // Removing an entire baselined file is stale until its entry is dropped.
  const deleted = fixture('deleted')
  const removed = join(deleted, 'docs/kit/removed.md')
  writeFileSync(removed, line(401))
  appendFileSync(join(deleted, index), '- [Removed](removed.md)\n')
  unlinkSync(join(deleted, baseline))
  assertCase('construct deleted-file baseline', 0, deleted, ok, init)
  unlinkSync(removed)
  cpSync(join(base, index), join(deleted, index))
  assertCase('deleted baselined file is stale', 1, deleted, `${stale}: violation removed`)
  assertCase('regeneration drops deleted file', 0, deleted, ok, regenerate)
  assertCase('deleted file baseline is current', 0, deleted, ok)

  // Wrapping a long list item can add indentation bytes while making it compliant.
  const wrap = fixture('wrap')
  const wrapReadme = join(wrap, 'README.md')
  writeFileSync(wrapReadme, `- ${line(399)}`)
  unlinkSync(join(wrap, baseline))
  assertCase('construct wrapped-list baseline', 0, wrap, ok, init)
  writeFileSync(wrapReadme, `- ${line(200)}  ${line(199)}`)
  assertCase('compliant wrapped list is stale', 1, wrap, `${stale}: violation removed`)
  assertCase('regeneration drops compliant wrapped list', 0, wrap, ok, regenerate)
  assertCase('wrapped list baseline is current', 0, wrap, ok)

  const size = fixture('size')
  const large = join(size, 'docs/kit/large.md')
  writeFileSync(large, line(399).repeat(150))
  appendFileSync(join(size, index), '- [Large](large.md)\n')
  assertCase('60000-byte file accepted', 0, size, ok)
  appendFileSync(large, '\n')
  assertCase('new file over 60000 bytes', 1, size, violation)

  // A fully compliant file drops out even if another metric grew.
  const drop = fixture('drop')
  const dropReadme = join(drop, 'README.md')
  writeFileSync(dropReadme, 'x\n'.repeat(30001))
  unlinkSync(join(drop, baseline))
  assertCase('construct oversized baseline', 0, drop, ok, init)
  writeFileSync(dropReadme, 'xx\n')
  assertCase('drop compliant file with a larger maximum', 0, drop, ok, regenerate)

  // A cwd .env or bunfig preload re-points the root unless the package.json flags close it.
  gate.assertLaunch(suite, tmp, 'DOC_HYGIENE_ROOT', broken, brokenLink)
  await suite.finish()
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
