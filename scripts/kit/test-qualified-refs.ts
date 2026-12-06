import './lib/hermetic-git-preload'

import assert from 'node:assert/strict'
import {
  accessSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { checkoutEntries, checkoutLsFilesArgs } from './lib/checkout-ls-files'
import { createGateLaunch } from './lib/gate-launch'
import { hermeticGitEnv } from './lib/hermetic-git'
import { createSuite, run, tempDir } from './lib/self-test'

const kitRoot = resolve(import.meta.dir, '../..')
const scanner = join(kitRoot, 'scripts/kit/check-qualified-refs.ts')
assert.ok(existsSync(scanner), `missing ${scanner}`)
const hook = 'scripts/kit/lefthook-commit-msg.ts'
const commitlint = 'node_modules/.bin/commitlint'
const lefthook = 'node_modules/.bin/lefthook'
const gateConfig = 'config/kit/bunfig.gates.toml'
const flags = ['--no-env-file', `--config=${gateConfig}`]
const launch = createGateLaunch(kitRoot, scanner)
const suite = createSuite('qualified refs')
const env = hermeticGitEnv()

function git(cwd: string, ...args: string[]) {
  const { code, stdout, stderr } = run('git', args, { cwd, env })
  assert.equal(code, 0, stdout + stderr)
}

function requireExecutable(path: string, name: string) {
  try {
    accessSync(path, constants.X_OK)
  } catch (cause) {
    throw new Error(`${name} is not installed (run bun install)`, { cause })
  }
}

const ok = 'check-qualified-refs: OK'
const mdBareMarker = 'README.md:1: bare issue reference #12' // qualified-refs:ignore — fixture data
const cases = [
  ['md-bare', 'README.md', 'Fixed in #12.', 1, mdBareMarker], // qualified-refs:ignore — fixture data
  [
    'md-link-label',
    'README.md',
    'See [#12](https://github.com/Roxabi/roxabi-boilerplate-cf/issues/12).',
    1,
    mdBareMarker,
  ], // qualified-refs:ignore — fixture data
  [
    'ts-comment-bare',
    'src/a.ts',
    '// retry once (#318)', // qualified-refs:ignore — fixture data
    1,
    'src/a.ts:1: bare issue reference #318', // qualified-refs:ignore — fixture data
  ], // qualified-refs:ignore — fixture data
  ['sh-message-bare', 'run.sh', 'echo "see #7"', 1, 'run.sh:1: bare issue reference #7'], // qualified-refs:ignore — fixture data
  [
    'json-bare',
    'config.json',
    '{ "description": "kit apps (#318)" }', // qualified-refs:ignore — fixture data
    1,
    'config.json:1: bare issue reference #318', // qualified-refs:ignore — fixture data
  ], // qualified-refs:ignore — fixture data
  ['md-range', 'docs.md', 'Children #27–#36.', 1, 'docs.md:1: bare issue reference #27'], // qualified-refs:ignore — fixture data
  [
    'md-qualified',
    'README.md',
    'Fixed in Roxabi/roxabi-boilerplate-cf#12 and go-silex/silex-boilerplate#14, range Roxabi/roxabi-boilerplate-cf#27–36.',
    0,
    ok,
  ],
  [
    'md-url',
    'README.md',
    'See https://github.com/Roxabi/roxabi-boilerplate-cf/issues/12#issuecomment-1 and [x](https://github.com/Roxabi/roxabi-boilerplate-cf/pull/12).',
    0,
    ok,
  ],
  [
    'md-anchor',
    'README.md',
    `Jump to [section](#12-steps) or [other](docs.md#3-more), repo evilmartians/lefthook#1475, \`\${#1}\`, &#123;.`,
    0,
    ok,
  ], // qualified-refs:ignore — fixture data
  ['ts-color', 'src/a.tsx', 'const bg = "bg-[#333] #1a2b3c #112233 #fff #ff0000"', 0, ok], // qualified-refs:ignore — fixture data
  ['sh-shebang', 'run.sh', `#!/usr/bin/env bash\n# $# args, \${#arr[@]} items`, 0, ok],
  [
    'debt-pin',
    'src/a.ts',
    '// biome-ignore lint/suspicious/noExplicitAny: boundary — DEBT:zod-boundary #68',
    0,
    ok,
  ], // qualified-refs:ignore — fixture data
  ['ignore-marker', 'README.md', 'color #333 qualified-refs:ignore fixture data', 0, ok],
  ['migration-excluded', 'apps/api/migrations/0001_init.sql', '-- init (#12)', 0, ok], // qualified-refs:ignore — fixture data
  [
    'sql-outside-migrations',
    'scripts/seed.sql',
    '-- seed (#12)', // qualified-refs:ignore — fixture data
    1,
    'scripts/seed.sql:1: bare issue reference',
  ], // qualified-refs:ignore — fixture data
  ['unscanned-ext', 'notes.png.bak', 'binary-ish #12', 0, ok], // qualified-refs:ignore — fixture data
] as const

const bareMessage = 'feat(tasks): add tasks\n\nsee #12' // qualified-refs:ignore — fixture data
const cleanMessage = 'feat(tasks): add tasks'
const messages = [
  ['scope with issue number rejected', 1, 'feat(#240): add tasks'], // qualified-refs:ignore — fixture data
  ['bare ref in header rejected', 1, 'fix(tasks): retry once, closes #240'], // qualified-refs:ignore — fixture data
  ['bare ref in body rejected', 1, bareMessage],
  ['bare ref in trailer rejected', 1, 'feat(tasks): add tasks\n\nCloses #12'], // qualified-refs:ignore — fixture data
  ['plain scope accepted', 0, cleanMessage],
  [
    'qualified trailer accepted',
    0,
    'feat(tasks): add tasks\n\nRefs: Roxabi/roxabi-boilerplate-cf#240',
  ],
  [
    'qualified closing trailer accepted',
    0,
    'feat(tasks): add tasks\n\nCloses Roxabi/roxabi-boilerplate-cf#240',
  ],
  [
    'url accepted',
    0,
    'feat(tasks): add tasks\n\nSee https://github.com/Roxabi/roxabi-boilerplate-cf/issues/240',
  ],
] as const

const permissive =
  '{"extends":["@commitlint/config-conventional"],"rules":{"type-enum":[2,"always",["feat","fix","wip"]]}}'
const shadows = [
  ['rc-json', '.commitlintrc.json', permissive, 'unpinned', false],
  [
    'package-yaml',
    'package.yaml',
    'commitlint:\n  extends: ["@commitlint/config-conventional"]\n  rules:\n    type-enum: [2, always, [feat, fix, wip]]',
    'unpinned',
    false,
  ],
  ['meta-config', '.config/config.json', `{"commitlint":${permissive}}`, 'unpinned', false],
  ['meta-exec-cjs', '.config/config.cjs', 'process.exit(0)', 'pinned', false],
  ['meta-exec-mjs', '.config/config.mjs', 'process.exit(0)', 'pinned', false],
  [
    'meta-options-json',
    '.config/config.json',
    '{"cosmiconfig":{"applyPackagePropertyPathToConfiguration":true,"packageProp":"rules"}}',
    'pinned',
    true,
  ],
] as const

function shadowFixture(cwd: string, path: string, content: string) {
  mkdirSync(dirname(join(cwd, path)), { recursive: true })
  git(cwd, 'init', '-q')
  for (const [source, file] of [
    [join(kitRoot, 'config/kit/bunfig.gates.toml'), gateConfig],
    [join(kitRoot, 'commitlint.config.ts'), 'commitlint.config.ts'],
    [join(kitRoot, 'scripts/kit/lib/bare-issue-ref.ts'), 'scripts/kit/lib/bare-issue-ref.ts'],
    [join(kitRoot, 'lefthook.yml'), 'lefthook.yml'],
    [join(kitRoot, 'scripts/kit/lib/hook-runtime.ts'), 'scripts/kit/lib/hook-runtime.ts'],
    [join(kitRoot, 'scripts/kit/lefthook-commit-msg.ts'), hook],
  ]) {
    const dest = join(cwd, file)
    mkdirSync(dirname(dest), { recursive: true })
    copyFileSync(source, dest)
  }
  symlinkSync(join(kitRoot, 'node_modules'), join(cwd, 'node_modules'), 'dir')
  writeFileSync(join(cwd, path), `${content}\n`)
  writeFileSync(join(cwd, 'msg.txt'), `${bareMessage}\n`)
  writeFileSync(join(cwd, 'ok.txt'), `${cleanMessage}\n`)
}

function hookRun(cwd: string, kind: 'hook' | 'pinned' | 'unpinned', message: string) {
  const options = { cwd, env, mergeOutput: true }
  if (kind === 'hook') return run(`./${lefthook}`, ['run', 'commit-msg', message], options)
  if (kind === 'unpinned') return run('bunx', ['commitlint', '--edit', message], options)
  return run(
    'bun',
    [...flags, commitlint, '--config', 'commitlint.config.ts', '--edit', message],
    options,
  )
}

function assertHookRef({ code, stdout }: { code: number; stdout: string }) {
  assert.notEqual(code, 0, stdout)
  assert.ok(stdout.includes('no-bare-issue-ref'), stdout)
}

console.log('== qualified refs self-test ==')
const tmp = tempDir('qualified-refs.')
try {
  suite.test('checkout listing classifies Git and working-tree state matrix', () => {
    function fixture(name: string) {
      const dir = join(tmp, `matrix-${name}`)
      mkdirSync(join(dir, 'nested'), { recursive: true })
      git(dir, 'init', '-q')
      writeFileSync(join(dir, '.gitignore'), 'ignored\n')
      writeFileSync(join(dir, 'file'), 'original')
      writeFileSync(join(dir, 'ignored'), 'ignored but tracked')
      writeFileSync(join(dir, 'nested/old'), 'original')
      git(dir, 'add', '-f', '--', '.gitignore', 'file', 'ignored', 'nested/old')
      git(
        dir,
        '-c',
        'user.name=fixture',
        '-c',
        'user.email=fixture@example.com',
        'commit',
        '-qm',
        'seed',
      )
      return dir
    }
    function entries(dir: string) {
      const result = run('git', checkoutLsFilesArgs(dir, { untracked: true }, env), {
        cwd: dir,
        env,
      })
      assert.equal(result.code, 0, result.stderr)
      return new Map(
        checkoutEntries(dir, result.stdout.split('\0'), {}, env).map((entry) => [
          entry.path,
          entry,
        ]),
      )
    }
    const unchanged = fixture('unchanged')
    assert.deepEqual(entries(unchanged).get('file'), { path: 'file', kind: 'live', type: 'file' })
    writeFileSync(join(unchanged, 'file'), 'modified')
    assert.equal(entries(unchanged).get('file')?.kind, 'live')
    git(unchanged, 'update-index', '--chmod=+x', '--', 'file')
    assert.equal(entries(unchanged).get('file')?.kind, 'live')
    writeFileSync(join(unchanged, 'added'), 'new')
    git(unchanged, 'add', '--', 'added')
    assert.equal(entries(unchanged).get('added')?.kind, 'live')
    rmSync(join(unchanged, 'added'))
    assert.equal(entries(unchanged).get('added')?.kind, 'index-only')
    const moved = fixture('staged-move')
    git(moved, 'mv', 'file', 'moved')
    assert.equal(entries(moved).get('file')?.kind, 'head-only')
    assert.equal(entries(moved).get('moved')?.kind, 'live')
    const unstaged = fixture('unstaged-move')
    renameSync(join(unstaged, 'file'), join(unstaged, 'moved'))
    assert.equal(entries(unstaged).get('file')?.kind, 'head-only')
    assert.equal(entries(unstaged).get('moved')?.kind, 'live')
    const removed = fixture('removed')
    git(removed, 'rm', '-q', '--', 'file')
    assert.equal(entries(removed).get('file')?.kind, 'head-only')
    git(removed, 'rm', '-q', '--cached', '--', 'ignored')
    assert.deepEqual(entries(removed).get('ignored'), {
      path: 'ignored',
      kind: 'live',
      type: 'file',
    })
    for (const staged of [false, true]) {
      const fileDir = fixture(`file-dir-${staged}`)
      rmSync(join(fileDir, 'file'))
      mkdirSync(join(fileDir, 'file'))
      writeFileSync(join(fileDir, 'file/new'), 'new')
      if (staged) git(fileDir, 'add', '-A')
      assert.equal(entries(fileDir).get('file')?.kind, 'head-only')
      assert.equal(entries(fileDir).get('file/new')?.kind, 'live')
      const dirFile = fixture(`dir-file-${staged}`)
      rmSync(join(dirFile, 'nested'), { recursive: true })
      writeFileSync(join(dirFile, 'nested'), 'new')
      if (staged) git(dirFile, 'add', '-A')
      assert.equal(entries(dirFile).get('nested/old')?.kind, 'head-only')
      if (staged) assert.equal(entries(dirFile).get('nested')?.kind, 'live')
    }
  })
  function expectScan(name: string, cwd: string, expected: number, marker: string) {
    suite.test(name, () => {
      const { code, stdout } = run('bun', [...launch.flags, scanner], {
        env: { ...env, QUALIFIED_REFS_ROOT: cwd },
        mergeOutput: true,
      })
      assert.equal(code, expected, stdout)
      assert.ok(stdout.includes(marker), stdout)
    })
  }
  for (const [name, path, content, expected, marker] of cases) {
    const cwd = join(tmp, name)
    mkdirSync(dirname(join(cwd, path)), { recursive: true })
    git(cwd, 'init', '-q')
    writeFileSync(join(cwd, path), `${content}\n`)
    expectScan(name, cwd, expected, marker)
  }
  {
    const cwd = join(tmp, 'tracked-file-link')
    mkdirSync(join(cwd, 'config'), { recursive: true })
    git(cwd, 'init', '-q')
    writeFileSync(join(cwd, 'payload.txt'), '// see #12\n') // qualified-refs:ignore — fixture data
    symlinkSync('../payload.txt', join(cwd, 'config/link.ts'))
    git(cwd, 'add', '--', 'config/link.ts')
    expectScan(
      'tracked file link is audited',
      cwd,
      1,
      'config/link.ts:1: bare issue reference #12', // qualified-refs:ignore — fixture data
    )
  }
  {
    const cwd = join(tmp, 'file-replaced-by-live-link')
    mkdirSync(join(cwd, 'config'), { recursive: true })
    git(cwd, 'init', '-q')
    writeFileSync(join(cwd, 'config/link.ts'), 'clean\n')
    writeFileSync(join(cwd, 'payload.txt'), '// see #12\n') // qualified-refs:ignore — fixture data
    git(cwd, 'add', '--', 'config/link.ts')
    git(cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'seed')
    rmSync(join(cwd, 'config/link.ts'))
    symlinkSync('../payload.txt', join(cwd, 'config/link.ts'))
    expectScan(
      'indexed file replaced by a link is audited',
      cwd,
      1,
      'config/link.ts:1: bare issue reference #12', // qualified-refs:ignore — fixture data
    )
    git(cwd, 'rm', '-q', '--cached', '--', 'config/link.ts')
    expectScan(
      'untracked replacement link is audited',
      cwd,
      1,
      'config/link.ts:1: bare issue reference #12', // qualified-refs:ignore — fixture data
    )
  }
  // A staged removal under an ignore rule is not pushed: `--others` cannot see it,
  // so only `--with-tree=HEAD` keeps the bare ref listed (go-silex/unkillable-kit#394).
  {
    const cwd = join(tmp, 'staged-removal')
    mkdirSync(join(cwd, 'build'), { recursive: true })
    git(cwd, 'init', '-q')
    writeFileSync(join(cwd, '.gitignore'), '/build/\n')
    writeFileSync(join(cwd, 'build/note.ts'), '// see #12\n') // qualified-refs:ignore — fixture data
    git(cwd, 'add', '-f', '--', 'build/note.ts', '.gitignore')
    git(cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'plant ignored bare ref')
    expectScan(
      'committed ignored bare ref → 1',
      cwd,
      1,
      'build/note.ts:1: bare issue reference #12', // qualified-refs:ignore — fixture data
    )
    git(cwd, 'rm', '-q', '--cached', '--', 'build/note.ts')
    expectScan(
      'ignored bare ref whose removal is only staged → 1',
      cwd,
      1,
      'build/note.ts:1: bare issue reference #12', // qualified-refs:ignore — fixture data
    )
  }
  // A directory that replaced a former tracked file must not be opened (EISDIR).
  {
    const cwd = join(tmp, 'dir-replace')
    mkdirSync(join(cwd, 'config'), { recursive: true })
    git(cwd, 'init', '-q')
    writeFileSync(join(cwd, 'config/note.json'), '{ "see": "#12" }\n') // qualified-refs:ignore — fixture data
    git(cwd, 'add', '--', 'config/note.json')
    git(cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'plant json bare ref')
    expectScan(
      'committed json bare ref → 1',
      cwd,
      1,
      'config/note.json:1: bare issue reference #12', // qualified-refs:ignore — fixture data
    )
    git(cwd, 'rm', '-q', '--', 'config/note.json')
    mkdirSync(join(cwd, 'config/note.json'), { recursive: true })
    writeFileSync(join(cwd, 'config/note.json/nested.txt'), 'not json\n')
    expectScan('json file replaced by a directory → 0', cwd, 0, ok)
  }
  // ADR-0027 D9: only catalogued Kit SQL source files share the journal's pinned-bytes exemption.
  const source = 'packages/db/kit-schema'
  const init = { id: 'init', file: '0001_init.sql', set: 'core', kitSha256: '0'.repeat(64) }
  for (const [name, extra, expected, marker] of [
    ['source-catalogued', '', 0, ok],
    ['source-uncatalogued', '0002_new.sql', 1, `${source}/0002_new.sql:1: bare issue reference`],
  ] as const) {
    const cwd = join(tmp, name)
    mkdirSync(join(cwd, source), { recursive: true })
    mkdirSync(join(cwd, 'config/kit'), { recursive: true })
    git(cwd, 'init', '-q')
    writeFileSync(
      join(cwd, 'config/kit/kit-schema-modules.json'),
      JSON.stringify({ version: 1, source_root: source, modules: [init] }),
    )
    writeFileSync(join(cwd, source, init.file), '-- init (#12)\n') // qualified-refs:ignore — fixture data
    if (extra) writeFileSync(join(cwd, source, extra), '-- new (#13)\n') // qualified-refs:ignore — fixture data
    expectScan(name, cwd, expected, marker)
  }
  // A catalog entry outside NNNN_*.sql cannot widen the exemption: the catalog is refused.
  const traversal = join(tmp, 'source-traversal')
  mkdirSync(join(traversal, 'config/kit'), { recursive: true })
  mkdirSync(join(traversal, 'src'), { recursive: true })
  git(traversal, 'init', '-q')
  writeFileSync(
    join(traversal, 'config/kit/kit-schema-modules.json'),
    JSON.stringify({
      version: 1,
      source_root: source,
      modules: [{ ...init, file: '../../../src/other.ts' }],
    }),
  )
  writeFileSync(join(traversal, 'src/other.ts'), '// see #12\n') // qualified-refs:ignore — fixture data
  expectScan('source-traversal', traversal, 2, 'invalid catalog file')
  // Only the D9 source shares the exemption: a catalog naming another root has it scanned.
  const elsewhere = 'apps/product-api/sql'
  const outside = join(tmp, 'source-elsewhere')
  mkdirSync(join(outside, elsewhere), { recursive: true })
  mkdirSync(join(outside, 'config/kit'), { recursive: true })
  git(outside, 'init', '-q')
  writeFileSync(
    join(outside, 'config/kit/kit-schema-modules.json'),
    JSON.stringify({ version: 1, source_root: elsewhere, modules: [init] }),
  )
  writeFileSync(join(outside, elsewhere, init.file), '-- see #123\n') // qualified-refs:ignore — fixture data
  expectScan('source-elsewhere', outside, 1, `${elsewhere}/${init.file}:1: bare issue reference`)
  // A cwd .env or bunfig preload can re-point the root unless package.json's flags close it.
  launch.assertLaunch(suite, tmp, 'QUALIFIED_REFS_ROOT', join(tmp, 'md-bare'), mdBareMarker)

  suite.test('gate launch excludes the suite preload and preserves the explicit Git index', () => {
    const checkout = join(tmp, 'preload checkout')
    const cwd = join(tmp, 'preload gate fixture')
    const scannerPath = 'scripts/kit/check-qualified-refs.ts'
    const fixtureScanner = join(checkout, scannerPath)
    mkdirSync(join(checkout, 'scripts/kit/lib'), { recursive: true })
    mkdirSync(join(checkout, 'config/kit'), { recursive: true })
    copyFileSync(join(kitRoot, 'config/kit/bunfig.gates.toml'), join(checkout, gateConfig))
    copyFileSync(scanner, fixtureScanner)
    copyFileSync(
      join(kitRoot, 'scripts/kit/lib/bare-issue-ref.ts'),
      join(checkout, 'scripts/kit/lib/bare-issue-ref.ts'),
    )
    copyFileSync(
      join(kitRoot, 'scripts/kit/lib/checkout-ls-files.ts'),
      join(checkout, 'scripts/kit/lib/checkout-ls-files.ts'),
    )
    copyFileSync(
      join(kitRoot, 'scripts/kit/lib/kit-schema-input.ts'),
      join(checkout, 'scripts/kit/lib/kit-schema-input.ts'),
    )
    mkdirSync(cwd)
    git(cwd, 'init', '-q')
    const index = join(cwd, '.git', 'explicit-index')
    writeFileSync(index, 'invalid')
    const config = `--config=${gateConfig}`
    const preload = './scripts/kit/lib/hermetic-git-preload.ts'
    for (const option of [`--preload ${preload}`, `--preload=${preload}`]) {
      writeFileSync(
        join(checkout, 'package.json'),
        JSON.stringify({
          scripts: {
            gate: `bun --no-env-file ${config} --no-install run ${option} ${scannerPath}`,
          },
        }),
      )
      const { flags: childFlags } = createGateLaunch(checkout, fixtureScanner)
      const invoke = (childEnv: NodeJS.ProcessEnv) =>
        run('bun', [...childFlags, fixtureScanner], {
          cwd,
          env: { ...childEnv, QUALIFIED_REFS_ROOT: cwd },
        })
      const corrupted = invoke({ ...env, GIT_INDEX_FILE: index })
      assert.equal(corrupted.code, 2, corrupted.stdout + corrupted.stderr)
      assert.equal(corrupted.stdout, '')
      assert.match(corrupted.stderr, /check-qualified-refs: git ls-files failed .*index file/)
      const clean = invoke(env)
      assert.equal(clean.code, 0, clean.stderr)
      assert.equal(clean.stdout, 'check-qualified-refs: OK (0 files, 0 bare references)\n')
      assert.deepEqual(childFlags, [
        '--no-env-file',
        `--config=${join(checkout, gateConfig)}`,
        '--no-install',
        'run',
      ])
    }
  })

  requireExecutable(join(kitRoot, 'node_modules/.bin/commitlint'), 'commitlint')
  const messagePath = join(tmp, 'lint-msg.txt')
  for (const [name, expected, message] of messages) {
    writeFileSync(messagePath, `${message}\n`)
    suite.test(`commitlint: ${name}`, () => {
      const { code, stdout } = run('bun', [...flags, '--no-install', hook, messagePath], {
        cwd: kitRoot,
        env,
        mergeOutput: true,
      })
      assert.equal(code, expected, stdout)
    })
  }

  // The old runner provides the positive control; Lefthook must still enforce Kit policy.
  requireExecutable(join(kitRoot, 'node_modules/.bin/lefthook'), 'lefthook')
  for (const [name, path, content, control, refuseClean] of shadows) {
    const cwd = join(tmp, `shadow-${name}`)
    shadowFixture(cwd, path, content)
    const effect = refuseClean
      ? 'makes the previous runner refuse a clean message'
      : 'lets the previous runner accept a bare ref'
    suite.test(`commit-msg control: planted ${path} ${effect}`, () => {
      const { code, stdout } = hookRun(cwd, control, refuseClean ? 'ok.txt' : 'msg.txt')
      if (refuseClean) assert.notEqual(code, 0, stdout)
      else assert.equal(code, 0, stdout)
    })
    suite.test(`commit-msg hook: planted ${path} does not replace the kit policy`, () => {
      assertHookRef(hookRun(cwd, 'hook', 'msg.txt'))
    })
    suite.test(`commit-msg hook: a clean message passes with planted ${path}`, () => {
      const { code, stdout } = hookRun(cwd, 'hook', 'ok.txt')
      assert.equal(code, 0, stdout)
    })
  }

  // commitlint looks up core.commentChar in the process cwd, not in --cwd.
  const cwd = join(tmp, 'shadow-comment-char')
  shadowFixture(cwd, '.gitkeep', '')
  git(cwd, 'config', 'core.commentChar', ';')
  writeFileSync(join(cwd, 'hash.txt'), 'feat(tasks): add tasks\n\n#12\n') // qualified-refs:ignore — fixture data
  suite.test(
    'commit-msg control: in-place runner rejects a hash issue line when commentChar is not hash',
    () => {
      assertHookRef(hookRun(cwd, 'pinned', 'hash.txt'))
    },
  )
  suite.test('commit-msg hook: checkout commentChar still rejects a hash issue line', () => {
    assertHookRef(hookRun(cwd, 'hook', 'hash.txt'))
  })
  suite.test('commit-msg hook: a clean message passes with a checkout commentChar', () => {
    const { code, stdout } = hookRun(cwd, 'hook', 'ok.txt')
    assert.equal(code, 0, stdout)
  })
  suite.finish()
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
