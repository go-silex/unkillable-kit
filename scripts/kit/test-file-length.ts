import assert from 'node:assert/strict'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { expectExit, gate, git, repo, suite, write } from './lib/quality-gate-fixture'

const PRODUCT = 'config/product/file_exemptions.txt'
const KIT = 'config/kit/file_exemptions.txt'
const GOD = 'apps/acme-web/src/god.tsx'
const KIT_PATH = 'packages/ui/src/x.ts'
const product = (tree: string, ...lines: string[]) =>
  write(join(tree, PRODUCT), `${lines.join('\n')}\n`)
const kit = (tree: string, text = '') => write(join(tree, KIT), text)
const plant = (tree: string, path: string, count: number) =>
  write(join(tree, path), Array.from({ length: count }, (_, i) => `// line ${i + 1}\n`).join(''))
const check = (tree: string, mode: 'tree' | 'staged', env?: NodeJS.ProcessEnv) =>
  gate(tree, 'check_file_length.ts', { QG_FILE_MODE: mode, ...env })

suite('CP-FILE-LENGTH matrix', (tmp, test) => {
  const make = (name: string) => repo(join(tmp, name), 'file-length')
  const run = (
    name: string,
    tree: string,
    code: number,
    tag?: RegExp,
    mode: 'tree' | 'staged' = 'tree',
    env?: NodeJS.ProcessEnv,
  ) => {
    test(name, () => expectExit(check(tree, mode, env), code, tag))
  }
  const allow = make('allow')
  kit(allow)
  plant(allow, GOD, 350)
  product(allow, `${GOD}  # 400 lines — ticket test`)
  run('allow 350 lines under product cap 400 → 0', allow, 0)

  const over = make('over')
  kit(over)
  plant(over, GOD, 50)
  product(over, `${GOD}  # 20 lines — ticket test`)
  run('over declared product cap → 1', over, 1, /config\/product\/file_exemptions.txt/)

  for (const [name, path, tag, expected] of [
    ['refuse packages/...', 'packages/ui/src/components/ui/sidebar.tsx', 'pkg'],
    ['refuse apps/example-web/...', 'apps/example-web/src/routes/notes.tsx', 'exweb'],
    ['refuse apps/example-web-branded/...', 'apps/example-web-branded/src/god.tsx', 'branded'],
    ['refuse apps/mcp-example/...', 'apps/mcp-example/src/index.ts', 'mcp'],
    ['refuse unsuffixed apps/acme/...', 'apps/acme/foo.ts', 'unsuf'],
    ['refuse scripts/kit/...', 'scripts/kit/check_file_length.sh', 'skit'],
    [
      'refuse .. traversal',
      'apps/acme-web/../../packages/ui/src/components/ui/sidebar.tsx',
      'dotdot',
      /non-canonical/,
    ],
    ['refuse leading ./', `./${GOD}`, 'dotslash', /non-canonical/],
  ] as const) {
    const tree = make(tag)
    kit(tree)
    product(tree, `${path}  # 999 lines — should fail`)
    run(name, tree, 1, expected ?? /not a product-app path/)
  }

  const noCap = make('nocap')
  kit(noCap)
  product(noCap, GOD)
  run('product line without cap → 1', noCap, 1, /missing cap/)

  for (const [name, path, tag] of [
    ['product wildcard → 1', 'apps/acme-web/**', 'wild'],
    ['product *.tsx wildcard → 1', 'apps/acme-web/*.tsx', 'wild2'],
  ]) {
    const tree = make(tag)
    kit(tree)
    product(tree, `${path}  # 400 lines — no`)
    run(name, tree, 1, /wildcard/)
  }

  const vsKit = make('dupkit')
  kit(vsKit, `${GOD}  # 400 lines — kit\n`)
  product(vsKit, `${GOD}  # 400 lines — product`)
  run('path in both registers → 1', vsKit, 1, /duplicate vs kit/)

  const dup = make('dupin')
  kit(dup)
  product(dup, `${GOD}  # 400 lines — a`, `${GOD}  # 500 lines — b`)
  run('duplicate $1 different comments → 1', dup, 1, /duplicate/)

  const absent = make('absent')
  kit(absent)
  plant(absent, 'apps/acme-web/src/ok.tsx', 5)
  run('product file absent → 0', absent, 0)

  const emptyStaged = make('emptystaged')
  kit(emptyStaged)
  product(emptyStaged, `${KIT_PATH}  # 9 lines — no`)
  run('invalid product + staged + no TS → 1', emptyStaged, 1, /not a product-app path/, 'staged')

  const unstaged = make('unstaged')
  kit(unstaged)
  plant(unstaged, GOD, 350)
  git(unstaged, 'add', GOD)
  product(unstaged, `${GOD}  # 400 lines — dirty only`)
  run('staged TS + worktree-only product line → 1', unstaged, 1, /max 300/, 'staged')

  const stagedOk = make('stagedok')
  kit(stagedOk)
  plant(stagedOk, GOD, 350)
  product(stagedOk, `${GOD}  # 400 lines — indexed`)
  git(stagedOk, 'add', GOD, PRODUCT)
  run('staged allow under cap → 0', stagedOk, 0, undefined, 'staged')

  const both = make('both')
  kit(both)
  plant(both, GOD, 350)
  product(both, `${GOD}  # 400 lines — both`)
  git(both, 'add', GOD, PRODUCT)
  run('tree allow agrees → 0', both, 0)
  run('staged allow agrees → 0', both, 0, undefined, 'staged')

  const refuseBoth = make('refboth')
  kit(refuseBoth)
  product(refuseBoth, `${KIT_PATH}  # 9 lines — no`)
  run('tree kit-path refuse agrees → 1', refuseBoth, 1, /not a product-app path/)
  run('staged kit-path refuse agrees → 1', refuseBoth, 1, /not a product-app path/, 'staged')

  run('QG_FILE_MAX without sentinel → 1', absent, 1, /QG_FILE_HARNESS_SENTINEL/, 'tree', {
    QG_FILE_MAX: '99999',
  })
  const sentinel = make('sentinel')
  kit(sentinel)
  plant(sentinel, 'apps/acme-web/src/ok.tsx', 5)
  const marker = join(sentinel, '.qg-harness')
  write(marker, '')
  run('QG_FILE_MAX with sentinel → 0', sentinel, 0, undefined, 'tree', {
    QG_FILE_MAX: '99999',
    QG_FILE_HARNESS_SENTINEL: marker,
  })

  const missing = make('missing-root')
  rmSync(join(missing, 'packages'), { recursive: true })
  run('missing packages/ → 1', missing, 1, /not found/)
  run('missing packages/ + disable → 0', missing, 0, undefined, 'tree', {
    QG_FILE_LENGTH_DISABLE: '1',
  })

  const newline = make('newline')
  kit(newline)
  plant(newline, 'apps/acme-web/src/nl\ngod.tsx', 301)
  git(newline, 'add', '-A')
  run('staged newline name over cap → 1', newline, 1, /max 300/, 'staged')

  const diffFail = make('diff-fails')
  mkdirSync(join(diffFail, 'config/kit'), { recursive: true })
  const notAnIndex = join(tmp, 'not-an-index')
  mkdirSync(notAnIndex)
  plant(diffFail, 'apps/acme-web/src/ok.tsx', 5)
  git(diffFail, 'add', '-A')
  // Git's error is locale-specific. Like the Bash test, require a hard failure rather than a specific code.
  test('failing git diff --cached is a hard error', () => {
    const result = check(diffFail, 'staged', { GIT_INDEX_FILE: notAnIndex })
    assert.ok(result.status !== null && result.status !== 0, result.output)
  })

  test('qg.conf non-exported defaults are used by both checks', () => {
    const tree = make('shell-settings')
    write(join(tree, 'config/kit/qg.conf'), `: "\${QG_FILE_MAX:=2}"\n: "\${QG_FOLDER_MAX:=1}"\n`)
    plant(tree, GOD, 3)
    plant(tree, 'apps/acme-web/src/second.ts', 1)
    expectExit(check(tree, 'tree'), 1, /3 lines \(max 2\)/)
    expectExit(gate(tree, 'check_folder_size.ts'), 1, /2 files \(max 1\)/)
  })
})
