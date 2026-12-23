import './lib/hermetic-git-preload'

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { declareOmission, LOADER_FILES } from './lib/omission-fixture.ts'
import {
  run as bun,
  CONFIG,
  expectExit,
  gate,
  git,
  ROOT,
  refusedPaths,
  register,
  repo,
  suite,
  write,
} from './lib/quality-gate-fixture'

const PRODUCT = 'config/product/file_exemptions.txt'
const KIT = 'config/kit/file_exemptions.txt'
const GOD = 'apps/acme-web/src/god.tsx'
const KIT_PATH = 'packages/ui/src/x.ts'
const product = (tree: string, ...lines: string[]) => register(tree, PRODUCT, ...lines)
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
    ...refusedPaths.map(([name, file, , tag]) => [name, file, tag] as const),
    ['refuse apps/example-web-branded/...', 'apps/example-web-branded/src/god.tsx', 'branded'],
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
  plant(dup, GOD, 5)
  product(dup, `${GOD}  # 400 lines — a`, `${GOD}  # 500 lines — b`)
  run('duplicate $1 different comments → 1', dup, 1, /duplicate/)

  const absent = make('absent')
  kit(absent)
  plant(absent, 'apps/acme-web/src/ok.tsx', 5)
  run('product file absent → 0', absent, 0)

  const ghost = make('ghost')
  kit(ghost)
  plant(ghost, 'apps/acme-web/src/ok.tsx', 5)
  product(ghost, 'apps/acme-web/src/messages/en.ts  # 400 lines — deleted catalog')
  run('product exemption path not a file → 1', ghost, 1, /not a file/)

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

  test('staged exemption targets follow the index, not the worktree', () => {
    const tree = make('index-targets')
    kit(tree)
    plant(tree, GOD, 5)
    product(tree, `${GOD}  # 400 lines — tracked`)
    git(tree, 'add', GOD, PRODUCT)
    git(tree, 'commit', '-m', 'fixture')
    expectExit(check(tree, 'staged'), 0)
    git(tree, 'rm', '--cached', GOD)
    expectExit(check(tree, 'staged'), 1, /not a file/)
    expectExit(check(tree, 'tree'), 0)
  })

  test('unstaged deletion does not invalidate an indexed exemption', () => {
    const tree = make('index-retained')
    kit(tree)
    plant(tree, GOD, 5)
    product(tree, `${GOD}  # 400 lines — tracked`)
    git(tree, 'add', GOD, PRODUCT)
    git(tree, 'commit', '-m', 'fixture')
    rmSync(join(tree, GOD))
    expectExit(check(tree, 'staged'), 0)
    expectExit(check(tree, 'tree'), 1, /not a file/)
  })

  test('staged add, rename, delete and file-directory swaps validate index entries', () => {
    const tree = make('index-changes')
    const renamed = 'apps/acme-web/src/renamed.ts'
    kit(tree)
    plant(tree, GOD, 5)
    plant(tree, 'apps/acme-web/src/keep.ts', 1)
    product(tree, `${GOD}  # 400 lines — added`)
    git(tree, 'add', GOD, PRODUCT)
    expectExit(check(tree, 'staged'), 0)
    git(tree, 'commit', '-m', 'fixture')
    git(tree, 'mv', GOD, renamed)
    expectExit(check(tree, 'staged'), 1, /not a file/)
    product(tree, `${renamed}  # 400 lines — renamed`)
    git(tree, 'add', PRODUCT)
    expectExit(check(tree, 'staged'), 0)
    git(tree, 'commit', '-m', 'rename fixture')
    git(tree, 'rm', renamed)
    expectExit(check(tree, 'staged'), 1, /not a file/)
    mkdirSync(join(tree, renamed), { recursive: true })
    plant(tree, `${renamed}/nested.ts`, 1)
    git(tree, 'add', `${renamed}/nested.ts`)
    expectExit(check(tree, 'staged'), 1, /not a file/)
    expectExit(check(tree, 'tree'), 1, /not a file/)
  })

  test('staged symlink entry remains an exemption target', () => {
    const tree = make('index-symlink')
    kit(tree)
    plant(tree, 'apps/acme-web/src/target.ts', 5)
    symlinkSync('target.ts', join(tree, GOD))
    product(tree, `${GOD}  # 400 lines — symlink`)
    git(tree, 'add', GOD, PRODUCT)
    expectExit(check(tree, 'staged'), 0)
  })

  run('QG_FILE_MAX without sentinel → 1', absent, 1, /QG_FILE_HARNESS_SENTINEL/, 'tree', {
    QG_FILE_MAX: '99999',
  })
  const sentinel = make('sentinel')
  kit(sentinel)
  plant(sentinel, 'apps/acme-web/src/ok.tsx', 4)
  const marker = join(sentinel, '.qg-harness')
  write(marker, '')
  run('QG_FILE_MAX with sentinel → 0', sentinel, 0, undefined, 'tree', {
    QG_FILE_MAX: '99999',
    QG_FILE_HARNESS_SENTINEL: marker,
  })

  run('default file cap without qg.conf → 0', sentinel, 0)
  run('environment file cap without qg.conf → 1', sentinel, 1, /4 lines \(max 3\)/, 'tree', {
    QG_FILE_MAX: '3',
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

  test('shipped qg.conf scans scripts/kit, not product-owned scripts/product', () => {
    const tree = make('scripts-root')
    kit(tree, 'scripts/kit/long.ts  # 301 lines — fixture\n')
    cpSync(join(ROOT, 'config/kit/qg.conf'), join(tree, 'config/kit/qg.conf'))
    plant(tree, 'scripts/kit/long.ts', 301)
    plant(tree, 'scripts/product/report.ts', 301)
    git(tree, 'add', '-A')
    expectExit(check(tree, 'tree'), 0)
    expectExit(check(tree, 'staged'), 0)
    kit(tree)
    expectExit(check(tree, 'tree'), 1, /scripts\/kit\/long\.ts - 301 lines \(max 300\)/)
  })

  test('staged rename checks the destination against its own cap', () => {
    const tree = make('scripts-rename')
    const source = 'scripts/kit/old.ts'
    const destination = 'scripts/kit/new.ts'
    cpSync(join(ROOT, 'config/kit/qg.conf'), join(tree, 'config/kit/qg.conf'))
    kit(tree, `${source}  # 301 lines — fixture\n`)
    plant(tree, source, 301)
    git(tree, 'add', '-A')
    git(tree, 'commit', '-qm', 'add capped helper')
    git(tree, 'mv', source, destination)
    expectExit(check(tree, 'staged'), 1, /scripts\/kit\/new\.ts - 301 lines \(max 300\)/)
  })

  for (const kind of ['add', 'rename'] as const) {
    test(`staged ${kind} tolerates a worktree parent replaced by a file`, () => {
      const tree = make(`parent-file-${kind}`)
      const source = 'scripts/kit/old.ts'
      const parent = 'scripts/kit/nested'
      const destination = `${parent}/long.ts`
      cpSync(join(ROOT, 'config/kit/qg.conf'), join(tree, 'config/kit/qg.conf'))
      if (kind === 'rename') {
        plant(tree, source, 301)
        kit(tree, `${source}  # 301 lines — fixture\n`)
        git(tree, 'add', '-A')
        git(tree, 'commit', '-qm', 'add capped helper')
        mkdirSync(join(tree, parent), { recursive: true })
        git(tree, 'mv', source, destination)
      } else {
        plant(tree, destination, 301)
        git(tree, 'add', destination)
      }
      kit(tree, `${destination}  # 301 lines — fixture\n`)
      git(tree, 'add', KIT)
      rmSync(join(tree, parent), { recursive: true })
      write(join(tree, parent), 'replacement\n')
      expectExit(check(tree, 'tree'), 1, /stale exemption \(file not found\)/)
      expectExit(check(tree, 'staged'), 0)
    })
  }

  test('staged paths still report other filesystem errors', () => {
    const tree = make('staged-symlink-loop')
    plant(tree, GOD, 1)
    git(tree, 'add', GOD)
    rmSync(join(tree, GOD))
    symlinkSync('god.tsx', join(tree, GOD))
    expectExit(check(tree, 'staged'), 1, /ELOOP/)
  })

  test('exact file limits pass', () => {
    const tree = make('exact-file-cap')
    plant(tree, GOD, 320)
    plant(tree, KIT_PATH, 300)
    product(tree, `${GOD} # 320 lines`)
    expectExit(check(tree, 'tree'), 0)
  })

  test('Kit exemptions fail in tree mode when at/below QG_FILE_MAX or missing', () => {
    const under = make('kit-stale-under')
    plant(under, KIT_PATH, 250)
    kit(under, `${KIT_PATH}  # 350 lines — shrunk below default\n`)
    expectExit(
      check(under, 'tree'),
      1,
      /stale exemption \(250 lines <= max 300\); remove the stale entry from config\/kit\/file_exemptions\.txt/,
    )
    expectExit(check(under, 'staged'), 0)

    plant(under, KIT_PATH, 300)
    expectExit(
      check(under, 'tree'),
      1,
      /stale exemption \(300 lines <= max 300\); remove the stale entry from config\/kit\/file_exemptions\.txt/,
    )

    plant(under, KIT_PATH, 301)
    expectExit(check(under, 'tree'), 0)

    const missingKit = make('kit-stale-missing')
    cpSync(
      join(ROOT, 'config/kit/zero-edit-zones.json'),
      join(missingKit, 'config/kit/zero-edit-zones.json'),
    )
    kit(missingKit, 'packages/email/src/deleted.ts  # 350 lines — removed file\n')
    expectExit(
      check(missingKit, 'tree'),
      1,
      /stale exemption \(file not found\); remove the stale entry from config\/kit\/file_exemptions\.txt/,
    )
    expectExit(check(missingKit, 'staged'), 0)
  })

  test('Product mode skips Kit exemption staleness while keeping Product and Kit caps', () => {
    const tree = make('product-skips-kit-staleness')
    cpSync(
      join(ROOT, 'config/kit/zero-edit-zones.json'),
      join(tree, 'config/kit/zero-edit-zones.json'),
    )
    write(
      join(tree, 'config/product/inheritance.json'),
      `{ "upstreamCommit": "${'a'.repeat(40)}" }\n`,
    )
    git(tree, 'remote', 'add', 'origin', 'https://github.com/acme/product.git')
    plant(tree, KIT_PATH, 250)
    plant(tree, GOD, 250)
    kit(
      tree,
      [
        'apps/example-web/src/messages/fr.ts  # 620 lines — omitted Kit App',
        `${KIT_PATH}  # 350 lines — under cap in Product`,
      ].join('\n'),
    )
    product(tree, `${GOD}  # 350 lines — under-cap Product exemption`)
    expectExit(check(tree, 'tree'), 0)

    // Existing Kit-exempted files exceeding their Kit cap still fail in Product mode.
    plant(tree, KIT_PATH, 351)
    expectExit(check(tree, 'tree'), 1, /exceeds exemption cap 350/)
  })

  test('under-cap Product exemption still passes in Kit and Product modes', () => {
    const tree = make('product-under-cap')
    kit(tree)
    plant(tree, GOD, 250)
    product(tree, `${GOD}  # 350 lines — product headroom`)
    expectExit(check(tree, 'tree'), 0)
  })

  test('Git and find signals are not successful scans', () => {
    const tree = make('signals')
    const bin = join(tree, 'bin')
    const stopper = '#!/bin/sh\nkill -"$GATE_SIGNAL" "$$"\n'
    mkdirSync(bin)
    writeFileSync(
      join(bin, 'git'),
      `#!/bin/sh\nif [ "$1" = "$GATE_COMMAND" ]; then kill -"$GATE_SIGNAL" "$$"; fi\nexec git.real "$@"\n`,
      { mode: 0o755 },
    )
    symlinkSync(Bun.which('git')!, join(bin, 'git.real'))
    writeFileSync(join(bin, 'find'), stopper, { mode: 0o755 })
    const PATH = `${bin}:${process.env.PATH}`
    expectExit(
      check(tree, 'tree', { PATH, GATE_COMMAND: 'rev-parse', GATE_SIGNAL: 'TERM' }),
      143,
      /git rev-parse: SIGTERM/,
    )
    expectExit(
      check(tree, 'staged', { PATH, GATE_COMMAND: 'show', GATE_SIGNAL: 'TERM' }),
      143,
      /git show .*SIGTERM/,
    )
    expectExit(
      check(tree, 'staged', { PATH, GATE_COMMAND: 'diff', GATE_SIGNAL: 'KILL' }),
      137,
      /git diff: SIGKILL/,
    )
    expectExit(check(tree, 'tree', { PATH, GATE_SIGNAL: 'TERM' }), 143, /find: SIGTERM/)
    write(join(tree, 'config/kit/qg.conf'), 'kill -TERM "$$"\n')
    expectExit(check(tree, 'tree'), 143, /qg.conf: SIGTERM/)
  })

  test('malformed UTF-8 cannot alias a worktree or indexed exemption', () => {
    const tree = make('malformed-register')
    const actual = 'apps/acme-web/src/\uFFFD.ts'
    const bad = Buffer.concat([
      Buffer.from('apps/acme-web/src/'),
      Buffer.from([0xff]),
      Buffer.from('.ts # 400 lines\n'),
    ])
    plant(tree, actual, 301)
    mkdirSync(join(tree, 'config/product'), { recursive: true })
    writeFileSync(join(tree, PRODUCT), bad)
    expectExit(check(tree, 'tree'), 1, /non-UTF-8 data .*ff/)
    git(tree, 'add', '-A')
    product(tree, `${actual} # 400 lines`)
    expectExit(check(tree, 'staged'), 1, /index:.*non-UTF-8 data .*ff/)
    product(tree, `${actual}\0 # 400 lines`)
    expectExit(check(tree, 'tree'), 1, /NUL in exemption register/)
  })
  test('malformed Git root, staged or tree paths are refused', () => {
    const tree = make('malformed-file-name')
    if (process.platform === 'linux') {
      const raw = Buffer.concat([
        Buffer.from(`${tree}/apps/`),
        Buffer.from([0xff]),
        Buffer.from('.ts'),
      ])
      writeFileSync(raw, 'export {}\n')
      expectExit(check(tree, 'tree'), 1, /scan path: non-UTF-8 data .*ff/)
      git(tree, 'add', '-A')
      expectExit(check(tree, 'staged'), 1, /scan path: non-UTF-8 data .*ff/)
    }
    const bin = join(tree, 'bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'git'), '#!/bin/sh\nprintf "/bad\\377\\n"\n', { mode: 0o755 })
    expectExit(
      check(tree, 'tree', { PATH: `${bin}:${process.env.PATH}` }),
      1,
      /git worktree path: non-UTF-8 data .*ff/,
    )
    make('root-newline')
    expectExit(check(make('root-newline\n'), 'tree'), 1, /git rev-parse: invalid worktree path/)
  })
  test('Bash glob spelling is retained, and ** has only one level', () => {
    const tree = make('glob-spelling')
    plant(tree, GOD, 301)
    git(tree, 'add', '-A')
    const config = join(tree, 'config/kit/qg.conf')
    write(config, "QG_FILE_ROOTS='apps/**'\n")
    expectExit(check(tree, 'staged'), 1, /301 lines \(max 300\)/)
    write(config, "QG_FILE_ROOTS='apps/./*'\n")
    expectExit(check(tree, 'tree'), 1, /apps\/\.\/acme-web\/src\/god\.tsx/)
    expectExit(check(tree, 'staged'), 0)
    write(config, "QG_FILE_ROOTS='./apps/*'\n")
    expectExit(check(tree, 'tree'), 1, /\.\/apps\/acme-web\/src\/god\.tsx/)
    if (process.platform === 'linux') {
      const raw = Buffer.concat([Buffer.from(`${tree}/apps/`), Buffer.from([0xff])])
      mkdirSync(raw)
      write(config, "QG_FILE_ROOTS='apps/*'\n")
      expectExit(check(tree, 'tree'), 1, /scan-root glob output: non-UTF-8 data .*ff/)
    }
  })
  test('Bash cap whitespace works and invalid caps fail closed', () => {
    const tree = make('file-cap-setting')
    const config = join(tree, 'config/kit/qg.conf')
    plant(tree, GOD, 3)
    write(config, "QG_FILE_MAX=$'\\n\\r\\v\\f +2\\t '\n")
    expectExit(check(tree, 'tree'), 1, /3 lines \(max/)
    write(config, "QG_FILE_MAX=$'2\\n'\n")
    expectExit(check(tree, 'tree'), 1, /integer expression expected/)
    write(config, 'QG_FILE_MAX=not-a-number\n')
    expectExit(check(tree, 'tree'), 1, /integer expression expected/)
  })
  test('raw-byte file roots cannot alias clean roots', () => {
    const tree = make('env-file-root')
    if (process.platform === 'linux') {
      const raw = Buffer.concat([Buffer.from(`${tree}/apps/raw-`), Buffer.from([0xff])])
      mkdirSync(raw)
      writeFileSync(Buffer.concat([raw, Buffer.from('/oversized.ts')]), 'x\n'.repeat(301))
    }
    mkdirSync(join(tree, 'apps/raw-\uFFFD'))
    write(join(tree, 'sentinel'), '')
    const env = { QG_FILE_HARNESS_SENTINEL: 'sentinel' }
    const checkRoot = () =>
      gate(tree, 'check_file_length.ts', env, ['QG_FILE_ROOTS', 'apps/raw-', ''])
    const expected = { status: 2, output: 'ERROR: QG_FILE_ROOTS: ambiguous path encoding\n' }
    assert.deepEqual(checkRoot(), expected)
    write(join(tree, 'config/kit/qg.conf'), '# keep the inherited settings\n')
    assert.deepEqual(checkRoot(), expected)
  })

  test('raw-byte file sentinel cannot alias an existing sentinel file', () => {
    const tree = make('env-file-sentinel')
    plant(tree, GOD, 301)
    write(join(tree, 'sentinel-\uFFFD'), '')
    assert.deepEqual(
      gate(tree, 'check_file_length.ts', { QG_FILE_MAX: '999' }, [
        'QG_FILE_HARNESS_SENTINEL',
        'sentinel-',
        '',
      ]),
      { status: 2, output: 'ERROR: QG_FILE_HARNESS_SENTINEL: ambiguous path encoding\n' },
    )
  })

  const manual = join(tmp, 'standalone-gates')
  mkdirSync(join(manual, 'scripts/kit'), { recursive: true })
  for (const file of ['check_lib.ts', 'check-deploy-cf-config.ts', 'check-zod-major.ts'])
    cpSync(join(ROOT, 'scripts/kit', file), join(manual, 'scripts/kit', file))
  const manualGate = (script: string, args: string[] = [], env: NodeJS.ProcessEnv = {}) =>
    bun(
      manual,
      [
        '--no-env-file',
        `--config=${join(ROOT, CONFIG)}`,
        'run',
        `scripts/kit/${script}.ts`,
        ...args,
      ],
      env,
    )

  test('CRLF deploy profile is valid and --print omits the D1 ID', () => {
    const data = [
      'cf_account_id',
      'cf_account_label',
      'environment',
      'zone_name',
      'api_hostname',
      'web_hostname',
      'worker_name_api',
      'd1_database_name',
      'd1_database_id',
      'r2_bucket_name',
      'cors_origins',
      'better_auth_url',
    ]
      .map((key) => `${key} = "${key === 'environment' ? 'staging' : `${key}-fixture`}"\r\n`)
      .join('')
    write(join(manual, 'config/kit/deploy.cf.example.toml'), '')
    const profile = join(manual, 'config/kit/deploy.cf.local.toml')
    write(profile, data)
    const summary = manualGate('check-deploy-cf-config', ['--print'])
    expectExit(summary, 0, /d1_database_name\s+= d1_database_name-fixture/)
    assert.doesNotMatch(summary.output, /d1_database_id/)
    write(profile, `${data}cf_account_label = "-neE"\r\n`)
    expectExit(
      manualGate('check-deploy-cf-config'),
      1,
      /non-placeholder value for: cf_account_label/,
    )
    write(profile, `${data}# NUL \0\n`)
    expectExit(manualGate('check-deploy-cf-config'), 1, /NUL in local deploy profile/)
    const assignments = data.replace(/^[^\n]*\n/, '')
    writeFileSync(
      profile,
      Buffer.concat([
        Buffer.from('cf_account_id = '),
        Buffer.from([0xff]),
        Buffer.from(`\n${assignments}`),
      ]),
    )
    expectExit(manualGate('check-deploy-cf-config'), 1, /deploy.cf.local.toml: non-UTF-8 data/)
    write(profile, `cf_account_id = \u2028\n${assignments}`)
    expectExit(manualGate('check-deploy-cf-config'), 1, /non-placeholder value for: cf_account_id/)
  })

  const paths = ['packages/core', 'packages/flows', 'packages/mcp']
  const apps = ['example-api', 'example-web', 'mcp-example']
  const v4 = '{"dependencies": {"zod": "^4.0.0"}}\n'
  const v5 = '{"dependencies": {"zod": "^5.0.0"}}\n'
  mkdirSync(join(manual, 'scripts/kit/lib'), { recursive: true })
  for (const file of LOADER_FILES) cpSync(join(ROOT, file), join(manual, file))
  write(join(manual, 'package.json'), '{"workspaces":["apps/*","packages/*"]}\n')
  write(
    join(manual, 'config/kit/zero-edit-zones.json'),
    JSON.stringify({
      version: 1,
      protected_prefixes: apps.map((app) => `apps/${app}/`),
      omittable_apps: ['example-web'],
    }),
  )
  for (const dir of paths) write(join(manual, dir, 'package.json'), v4)
  write(join(manual, 'apps/example-api/package.json'), v4)
  const webManifest = join(manual, 'apps/example-web/package.json')
  const webV4 = '{"name":"@kit/example-web","dependencies":{"zod": "^4.0.0"}}'
  write(webManifest, webV4)
  write(join(manual, 'apps/mcp-example/package.json'), v4)
  write(join(manual, 'bun.lock'), '{}\n')
  const pin = join(manual, 'packages/core/package.json')
  test('Zod refuses NUL and non-UTF-8 in a Package manifest', () => {
    try {
      write(pin, `${v4}\0`)
      expectExit(manualGate('check-zod-major'), 1, /NUL in packages\/core\/package\.json/)
      writeFileSync(
        pin,
        Buffer.concat([
          Buffer.from('{"dependencies": {"zod": "^4.'),
          Buffer.from([0xff]),
          Buffer.from('"}}\n'),
        ]),
      )
      expectExit(manualGate('check-zod-major'), 1, /packages\/core\/package.json: non-UTF-8 data/)
    } finally {
      write(pin, v4)
    }
  })
  git(manual, 'init', '-q')
  git(manual, 'add', '.')
  git(
    manual,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.com',
    'commit',
    '-qm',
    'Kit',
  )
  const kitCommit = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: manual,
    encoding: 'utf8',
  }).trim()
  test('Zod requires the example-web pin in Kit mode', () => {
    expectExit(manualGate('check-zod-major'), 0)
    write(webManifest, '{"name":"@kit/example-web"}')
    try {
      expectExit(
        manualGate('check-zod-major'),
        1,
        'apps/example-web/package.json has no zod pin (expected ^4.x)',
      )
    } finally {
      write(webManifest, webV4)
    }
  })
  declareOmission(manual, kitCommit, ['example-web'])
  git(manual, 'add', '-A')
  git(
    manual,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.com',
    'commit',
    '-qm',
    'Product',
  )

  test('Zod skips an omitted App and checks pins in carried Apps', () => {
    expectExit(
      manualGate('check-zod-major'),
      0,
      'check-zod-major: skipped Zod pin check for omitted Kit App example-web',
    )
    const retained = join(manual, 'apps/example-api/package.json')
    write(retained, v5)
    try {
      expectExit(
        manualGate('check-zod-major'),
        1,
        /apps\/example-api\/package\.json zod pin is not/,
      )
    } finally {
      write(retained, v4)
    }
  })
  test('Zod still rejects Package and lock violations with an omitted App', () => {
    write(pin, v5)
    try {
      expectExit(manualGate('check-zod-major'), 1, /packages\/core\/package\.json zod pin is not/)
    } finally {
      write(pin, v4)
    }
    const lockPath = join(manual, 'bun.lock')
    try {
      for (const [lock, message] of [
        ['{"packages":{"other/zod": ["zod@3.0.0"]}}\n', 'non-allowlisted zod@3 in bun.lock'],
        ['{"packages":{"zod": ["zod@5.0.0"]}}\n', 'zod 5.x in bun.lock'],
        [
          '{"workspaces":{"packages/core":{"dependencies":{"zod": "^5.0.0"}}}}\n',
          'zod 5.x in bun.lock',
        ],
      ]) {
        write(lockPath, lock)
        expectExit(manualGate('check-zod-major'), 1, message)
      }
    } finally {
      write(lockPath, '{}\n')
    }
  })
})
