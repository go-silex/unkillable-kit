import assert from 'node:assert/strict'
import { appendFileSync, cpSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { createGateLaunch } from './lib/gate-launch'
import { createSuite, run, tempDir } from './lib/self-test'

const kitRoot = resolve(import.meta.dirname, '../..')
const scanner = join(kitRoot, 'scripts/kit/check-bun-version.ts')
const gate = createGateLaunch(kitRoot, scanner)
const suite = createSuite('Bun version self-test')
const tmp = tempDir('bun-version.')
const requireFromKit = createRequire(join(kitRoot, 'package.json'))
mkdirSync(join(tmp, 'node_modules'), { recursive: true })
mkdirSync(join(tmp, 'scripts/kit/lib'), { recursive: true })
symlinkSync(dirname(requireFromKit.resolve('yaml/package.json')), join(tmp, 'node_modules/yaml'))
symlinkSync(
  join(kitRoot, 'scripts/kit/lib/stack-bun-keys.ts'),
  join(tmp, 'scripts/kit/lib/stack-bun-keys.ts'),
)

function check(name: string, code: number, tree: string, marker: string) {
  suite.test(name, () => {
    const result = run('bun', [...gate.flags, scanner], {
      env: { ...process.env, BUN_VERSION_ROOT: tree },
      mergeOutput: true,
    })
    assert.equal(result.code, code, result.stdout)
    assert.ok(result.stdout.includes(marker), result.stdout)
  })
}

try {
  const base = join(tmp, 'base')
  mkdirSync(join(base, '.dev'), { recursive: true })
  mkdirSync(join(base, '.github/workflows'), { recursive: true })
  mkdirSync(join(base, 'docs/kit/templates'), { recursive: true })
  writeFileSync(
    join(base, 'package.json'),
    `{
  "name": "fixture",
  "private": true,
  "packageManager": "bun@1.3.14"
}
`,
  )
  writeFileSync(
    join(base, '.dev/stack.yml'),
    `schema_version: "1.0"
runtime: bun
package_manager: bun
`,
  )
  writeFileSync(
    join(base, '.github/workflows/ci.yml'),
    `name: CI
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: oven-sh/setup-bun@v2
        with:
          bun-version-file: package.json
      - run: bun test
`,
  )
  writeFileSync(
    join(base, 'docs/kit/templates/product-ci.yaml'),
    `name: Product CI template
jobs:
  test:
    steps:
      - name: Set up Bun
        uses: oven-sh/setup-bun@v2
        with:
          bun-version-file: "package.json"
`,
  )
  check(
    'package.json version file is the only SSoT',
    0,
    base,
    'check-bun-version: OK (bun@1.3.14, 2 setup-bun step(s)',
  )

  const duplicate = join(tmp, 'duplicate')
  cpSync(base, duplicate, { recursive: true })
  appendFileSync(join(duplicate, '.dev/stack.yml'), 'bun_version: "1.3.14"\n')
  check('duplicated stack version', 1, duplicate, 'bun_version is forbidden at bun_version')

  const listed = join(tmp, 'listed')
  cpSync(base, listed, { recursive: true })
  writeFileSync(
    join(listed, '.dev/stack.yml'),
    `schema_version: "1.0"
runtime: bun
pins:
  - bun_version: "1.3.14"
`,
  )
  check(
    'list item bun_version',
    1,
    listed,
    '.dev/stack.yml:4: bun_version is forbidden at pins[0].bun_version',
  )

  const earlier = join(tmp, 'earlier-mention')
  cpSync(base, earlier, { recursive: true })
  writeFileSync(
    join(earlier, '.dev/stack.yml'),
    `schema_version: "1.0"
runtime: bun
note: bun_version appears here
# bun_version: "9.9.9"
pins:
  - bun_version: "1.3.14"
`,
  )
  check(
    'sequence key line, not an earlier scalar or comment',
    1,
    earlier,
    '.dev/stack.yml:6: bun_version is forbidden at pins[0].bun_version',
  )

  const decoy = join(tmp, 'string-decoy')
  cpSync(base, decoy, { recursive: true })
  writeFileSync(
    join(decoy, '.dev/stack.yml'),
    `schema_version: "1.0"
runtime: bun
note: |
  bun_version: "1.3.14"
  - bun_version: "1.3.14"
`,
  )
  check('string decoy is not a bun_version key', 0, decoy, 'check-bun-version: OK')

  const multilineKey = join(tmp, 'multiline-key')
  cpSync(base, multilineKey, { recursive: true })
  writeFileSync(
    join(multilineKey, '.dev/stack.yml'),
    `schema_version: "1.0"
runtime: bun
note: bun-version appears in this scalar
pins:
  - bun-version:
      1.3.14
`,
  )
  check(
    'multiline bun-version key, not the value or an earlier scalar',
    1,
    multilineKey,
    '.dev/stack.yml:5: bun_version is forbidden at pins[0].bun-version',
  )

  const multilineStep = join(tmp, 'multiline-step')
  cpSync(base, multilineStep, { recursive: true })
  writeFileSync(
    join(multilineStep, '.github/workflows/ci.yml'),
    `name: CI
jobs:
  test:
    steps:
      - name: "earlier bun-version: 9.9.9"
        uses: oven-sh/setup-bun@v2
        with:
          bun-version-file: package.json
          bun-version: |
            1.3.14
`,
  )
  check(
    'multiline with.bun-version reports the mapping key',
    1,
    multilineStep,
    '.github/workflows/ci.yml:9: numeric bun-version pin is forbidden: 1.3.14',
  )

  const stepMention = join(tmp, 'step-mention')
  cpSync(base, stepMention, { recursive: true })
  writeFileSync(
    join(stepMention, '.github/workflows/ci.yml'),
    `name: CI
jobs:
  test:
    steps:
      - name: "earlier bun-version: 9.9.9"
        uses: oven-sh/setup-bun@v2
        with:
          bun-version-file: package.json
        run: |
          bun-version: 1.2.3
`,
  )
  check(
    'scalar mention of bun-version is not a setup-bun input',
    0,
    stepMention,
    'check-bun-version: OK',
  )

  const pinned = join(tmp, 'pinned-workflow')
  cpSync(base, pinned, { recursive: true })
  writeFileSync(
    join(pinned, '.github/workflows/ci.yml'),
    `name: CI
jobs:
  test:
    steps:
      - uses: oven-sh/setup-bun@v2
        with:
          bun-version: 1.3.14
`,
  )
  check('numeric workflow pin', 1, pinned, 'numeric bun-version pin is forbidden: 1.3.14')

  const envUses = join(tmp, 'env-uses')
  cpSync(base, envUses, { recursive: true })
  writeFileSync(
    join(envUses, '.github/workflows/ci.yml'),
    `name: CI
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
        env: {uses: oven-sh/setup-bun@v2}
`,
  )
  check(
    'inline env.uses is not a setup-bun step',
    0,
    envUses,
    'check-bun-version: OK (bun@1.3.14, 1 setup-bun step(s)',
  )

  const aliased = join(tmp, 'aliased-stack')
  cpSync(base, aliased, { recursive: true })
  writeFileSync(
    join(aliased, '.dev/stack.yml'),
    `schema_version: "1.0"
runtime: bun
source: &versionBlock
  settings:
    bun-version: "1.3.14"
alternate: *versionBlock
`,
  )
  check(
    'intermediate alias reports the anchored bun-version key',
    1,
    aliased,
    '.dev/stack.yml:5: bun_version is forbidden at alternate.settings.bun-version',
  )
  gate.assertLaunch(suite, tmp, 'BUN_VERSION_ROOT', duplicate, 'bun_version is forbidden')
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
await suite.finish()
