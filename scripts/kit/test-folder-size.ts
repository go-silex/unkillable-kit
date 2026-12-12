import './lib/hermetic-git-preload'

import assert from 'node:assert/strict'
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  expectExit,
  gate,
  refusedPaths,
  register,
  repo,
  suite,
  write,
} from './lib/quality-gate-fixture'

const PRODUCT = 'config/product/folder_exemptions.txt'
const KIT = 'config/kit/folder_exemptions.txt'
const UI = 'apps/acme-web/src/ui'
const product = (tree: string, ...lines: string[]) => register(tree, PRODUCT, ...lines)
const kit = (tree: string, text = '') => write(join(tree, KIT), text)
function plant(tree: string, directory: string, count: number) {
  for (let i = 1; i <= count; i++)
    write(join(tree, directory, `f${i}.ts`), `export const n${i} = ${i}\n`)
}

suite('CP-FOLDER-SIZE matrix', (tmp, test) => {
  const make = (name: string) => repo(join(tmp, name), 'folder-size')
  const run = (name: string, tree: string, code: number, tag?: RegExp, env?: NodeJS.ProcessEnv) => {
    test(name, () => expectExit(gate(tree, 'check_folder_size.ts', env), code, tag))
  }
  const allow = make('allow')
  kit(allow)
  plant(allow, UI, 45)
  product(allow, `${UI}  # 50 files — ticket test`)
  run('allow 45 files under product cap 50 → 0', allow, 0)

  const over = make('over')
  kit(over)
  plant(over, UI, 12)
  product(over, `${UI}  # 10 files — ticket test`)
  run('over declared product cap → 1', over, 1, /config\/product\/folder_exemptions.txt/)

  for (const [name, path, tag, expected] of [
    ...refusedPaths.map(([name, , folder, tag]) => [name, folder, tag] as const),
    [
      'refuse .. traversal',
      'apps/acme-web/../../packages/ui/src/components/ui',
      'dotdot',
      /non-canonical/,
    ],
    ['refuse leading ./', `./${UI}`, 'dotslash', /non-canonical/],
  ] as const) {
    const tree = make(tag)
    kit(tree)
    product(tree, `${path}  # 99 files — should fail`)
    run(name, tree, 1, expected ?? /not a product-app path/)
  }

  const noCap = make('nocap')
  kit(noCap)
  product(noCap, UI)
  run('product line without cap → 1', noCap, 1, /missing cap/)

  const wild = make('wild')
  kit(wild)
  product(wild, 'apps/acme-web/**  # 50 files — no')
  run('product wildcard → 1', wild, 1, /wildcard/)

  const vsKit = make('dupkit')
  kit(vsKit, `${UI}  # 50 files — kit\n`)
  product(vsKit, `${UI}  # 50 files — product`)
  run('path in both registers → 1', vsKit, 1, /duplicate vs kit/)

  const dup = make('dupin')
  kit(dup)
  plant(dup, UI, 1)
  product(dup, `${UI}  # 50 files — a`, `${UI}  # 60 files — b`)
  run('duplicate $1 different comments → 1', dup, 1, /duplicate/)

  const absent = make('absent')
  kit(absent)
  plant(absent, 'apps/acme-web/src', 3)
  run('product file absent → 0', absent, 0)

  const ghost = make('ghost')
  kit(ghost)
  plant(ghost, 'apps/acme-web/src', 3)
  product(ghost, 'apps/acme-web/src/messages  # 50 files — deleted folder')
  run('product exemption path not a directory → 1', ghost, 1, /not a directory/)

  test('folder exemptions require a directory, not a file', () => {
    const tree = make('folder-file-swap')
    kit(tree)
    plant(tree, UI, 1)
    product(tree, `${UI}  # 50 files — directory`)
    expectExit(gate(tree, 'check_folder_size.ts'), 0)
    rmSync(join(tree, UI), { recursive: true })
    write(join(tree, UI), 'not a directory\n')
    expectExit(gate(tree, 'check_folder_size.ts'), 1, /not a directory/)
  })

  const missing = make('missing-root')
  rmSync(join(missing, 'packages'), { recursive: true })
  run('missing packages/ → 1', missing, 1, /not found/)
  run('missing packages/ + disable → 0', missing, 0, undefined, { QG_FOLDER_SIZE_DISABLE: '1' })

  test('environment folder cap applies without qg.conf', () => {
    const tree = make('env-folder-cap')
    plant(tree, UI, 3)
    expectExit(gate(tree, 'check_folder_size.ts'), 0)
    expectExit(gate(tree, 'check_folder_size.ts', { QG_FOLDER_MAX: '2' }), 1, /3 files \(max 2\)/)
  })

  test('exact folder limits pass; default cap rejects 41', () => {
    const tree = make('exact-folder-cap')
    plant(tree, UI, 41)
    expectExit(gate(tree, 'check_folder_size.ts'), 1, /41 files \(max 40\)/)
    rmSync(join(tree, UI, 'f41.ts'))
    expectExit(gate(tree, 'check_folder_size.ts'), 0, /all folders ≤ 40/)
    plant(tree, UI, 41)
    product(tree, `${UI} # 41 files`)
    expectExit(gate(tree, 'check_folder_size.ts'), 0)
  })

  if (process.platform === 'linux')
    test('malformed .ts symlink names are refused', () => {
      const tree = make('malformed-symlink')
      const raw = Buffer.concat([
        Buffer.from(`${tree}/apps/`),
        Buffer.from([0xff]),
        Buffer.from('.ts'),
      ])
      write(join(tree, 'target'), 'export {}\n')
      symlinkSync('../target', raw)
      expectExit(gate(tree, 'check_folder_size.ts'), 1, /non-UTF-8 data .*ff/)
    })

  test('overflowing declared folder cap is refused', () => {
    const tree = make('overflowing-folder-cap')
    plant(tree, UI, 1)
    product(tree, `${UI} # 9223372036854775808 files`)
    expectExit(gate(tree, 'check_folder_size.ts'), 1, /integer expression expected/)
  })

  if (process.platform === 'linux')
    test('raw-byte folder roots cannot alias clean roots', () => {
      const tree = make('env-folder-root')
      const raw = Buffer.concat([Buffer.from(`${tree}/apps/raw-`), Buffer.from([0xff])])
      mkdirSync(raw)
      for (let i = 0; i < 41; i++)
        writeFileSync(Buffer.concat([raw, Buffer.from(`/file-${i}.ts`)]), 'export {}\n')
      mkdirSync(join(tree, 'apps/raw-\uFFFD'))
      const checkRoot = () =>
        gate(tree, 'check_folder_size.ts', {}, ['QG_FOLDER_ROOTS', 'apps/raw-', ''])
      const expected = { status: 2, output: 'ERROR: QG_FOLDER_ROOTS: ambiguous path encoding\n' }
      assert.deepEqual(checkRoot(), expected)
      write(join(tree, 'config/kit/qg.conf'), '# keep the inherited settings\n')
      assert.deepEqual(checkRoot(), expected)
    })
})
