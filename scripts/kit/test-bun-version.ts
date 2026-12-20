import assert from 'node:assert/strict'
import { appendFileSync, cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createGateLaunch } from './lib/gate-launch'
import { createSuite, run, tempDir } from './lib/self-test'

const kitRoot = resolve(import.meta.dirname, '../..')
const scanner = join(kitRoot, 'scripts/kit/check-bun-version.ts')
const gate = createGateLaunch(kitRoot, scanner)
const suite = createSuite('Bun version self-test')
const tmp = tempDir('bun-version.')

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
  check('duplicated stack version', 1, duplicate, 'bun_version is forbidden')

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
  gate.assertLaunch(suite, tmp, 'BUN_VERSION_ROOT', duplicate, 'bun_version is forbidden')
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
await suite.finish()
