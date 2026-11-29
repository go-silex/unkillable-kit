import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  accessSync,
  appendFileSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { gateFlags } from './lib/hook-runtime.ts'

const root = resolve(import.meta.dirname, '../..')
const biome = join(root, 'node_modules/.bin/biome')
accessSync(biome, constants.X_OK)
const cwd = mkdtempSync(join(tmpdir(), 'lefthook-del-'))
const bin = join(cwd, 'bin')
const env: NodeJS.ProcessEnv = {
  ...process.env,
  PATH: `${bin}:${process.env.PATH}`,
  BIOME_TEST_BIN: biome,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: join(cwd, 'git-config'),
}
for (const key of [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_TEMPLATE_DIR',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_PARAMETERS',
])
  delete env[key]
const opts = { cwd, env, encoding: 'utf8' } as const
const git = (...args: string[]) => execFileSync('git', args, opts).replace(/\n+$/, '')
const stage = (...paths: string[]) => git('--literal-pathspecs', 'add', '-u', '--', ...paths)
const bunArgs = (name: string) => [
  ...gateFlags(root),
  join(root, `scripts/kit/lefthook-${name}.ts`),
]
const hook = (name: string) =>
  execFileSync(process.execPath, bunArgs(name), { cwd, env, stdio: 'inherit' })
const put = (path: string, contents: string) => writeFileSync(join(cwd, path), `${contents}\n`)
const text = (path: string) => readFileSync(join(cwd, path), 'utf8').replace(/\n+$/, '')

let passes = 0
let failures = 0
function check(name: string, test: () => void): void {
  try {
    test()
    console.log(`  PASS: ${name}`)
    passes++
  } catch (error) {
    console.error(`  FAIL: ${name}`, error)
    failures++
  }
}

try {
  mkdirSync(bin)
  put('git-config', '[maintenance]\n\tauto = false\n[gc]\n\tauto = 0')
  writeFileSync(
    join(bin, 'bunx'),
    '#!/bin/sh\n[ "$1" = biome ] || exit 1\nshift\nexec "$BIOME_TEST_BIN" "$@"\n',
    { mode: 0o755 },
  )
  git('init', '-q', '--template=')
  git('config', 'user.email', 'kit@example.com')
  git('config', 'user.name', 'kit')
  mkdirSync(join(cwd, 'artifacts'))
  const magic = ':(glob)magic*.txt'
  const newline = 'line\nbreak.txt'
  const baseline = {
    'keep.txt': 'keep',
    'gone.txt': 'gone',
    'artifacts/tracked.txt': 'tracked baseline',
    'literal[1].txt': 'literal baseline',
    'literal1.txt': 'neighbor baseline',
    'rename-old.txt': 'rename baseline',
    [magic]: 'magic baseline',
    'magic1.txt': 'magic neighbor baseline',
    [newline]: 'newline baseline',
  }
  for (const [path, contents] of Object.entries(baseline)) put(path, contents)
  git('--literal-pathspecs', 'add', ...Object.keys(baseline))
  git('commit', '-q', '-m', 'init')

  console.log('== delete-only ==')
  git('rm', '-q', 'gone.txt')
  hook('biome-staged')
  let status = git('diff', '--cached', '--name-status')
  check('D still staged after wrapper', () => assert.ok(status.includes('D\tgone.txt')))

  console.log('== mixed D + M ==')
  appendFileSync(join(cwd, 'keep.txt'), 'keep2\n')
  git('add', 'keep.txt')
  hook('biome-staged')
  status = git('diff', '--cached', '--name-status')
  check('D still staged in mixed', () => assert.ok(status.includes('D\tgone.txt')))
  check('M still staged in mixed', () => assert.ok(status.includes('M\tkeep.txt')))

  console.log('== fail-path restores D ==')
  hook('snapshot-deletes')
  git('checkout', 'HEAD', '--', 'gone.txt')
  git('add', 'gone.txt')
  // The Bash fixture restored in the EXIT trap of a failed gate (status 1).
  // Keep the deliberate failure and its cleanup isolated from the parent test.
  spawnSync(
    process.execPath,
    [
      ...gateFlags(root),
      '-e',
      `try { process.exitCode = 1 } finally { require('node:child_process').spawnSync(${JSON.stringify(process.execPath)}, ${JSON.stringify(bunArgs('restore-deletes'))}, { stdio: 'inherit' }) }`,
    ],
    { cwd, env, stdio: 'inherit' },
  )
  status = git('diff', '--cached', '--name-status')
  check('D restored after failed gate', () => assert.ok(status.includes('D\tgone.txt')))
  const dir = git('rev-parse', '--git-dir')
  check('no orphan leftover-index-tree', () =>
    assert.equal(existsSync(join(cwd, dir, 'lefthook-index-tree')), false),
  )

  console.log('== indexed ignored paths and literal restaging ==')
  put('artifacts/added.txt', 'added staged')
  put('normal-added.txt', 'normal added')
  git('add', 'artifacts/added.txt', 'normal-added.txt')
  put('.gitignore', '/artifacts/')
  put('artifacts/private.txt', 'ignored untracked')
  put('artifacts/tracked.txt', 'tracked staged')
  stage('artifacts/tracked.txt')
  put('artifacts/tracked.txt', 'tracked restaged')
  put('artifacts/added.txt', 'added restaged')
  put('literal[1].txt', 'literal staged')
  stage('literal[1].txt')
  put('literal[1].txt', 'literal restaged')
  put('literal1.txt', 'neighbor unstaged')
  put(magic, 'magic staged')
  put(newline, 'newline staged')
  stage(magic, newline)
  put(magic, 'magic restaged')
  put(newline, 'newline restaged')
  put('magic1.txt', 'magic neighbor unstaged')
  put('format.json', '{"value":1}')
  git('add', '--', 'format.json')
  const beforeWorktree = text('format.json')
  const beforeIndex = git('show', ':format.json')
  git('mv', 'rename-old.txt', 'rename-new.txt')
  hook('biome-staged')
  status = git('diff', '--cached', '--name-status', '-M')
  const inIndex = (path: string) => git('show', `:${path}`)
  check('ignored indexed M restaged', () => {
    assert.equal(inIndex('artifacts/tracked.txt'), 'tracked restaged')
    assert.ok(status.includes('M\tartifacts/tracked.txt'))
  })
  check('ignored indexed A restaged', () => {
    assert.equal(inIndex('artifacts/added.txt'), 'added restaged')
    assert.ok(status.includes('A\tartifacts/added.txt'))
  })
  check('ignored untracked neighbor remains unindexed', () => {
    const result = spawnSync(
      'git',
      ['ls-files', '--error-unmatch', '--', 'artifacts/private.txt'],
      opts,
    )
    assert.notEqual(result.status, 0)
  })
  check('literal glob filename restaged', () =>
    assert.equal(inIndex('literal[1].txt'), 'literal restaged'),
  )
  check('glob-matching tracked neighbor stays unstaged', () =>
    assert.equal(inIndex('literal1.txt'), 'neighbor baseline'),
  )
  check('pathspec magic filename restaged literally', () =>
    assert.equal(inIndex(magic), 'magic restaged'),
  )
  check('magic-matching tracked neighbor stays unstaged', () =>
    assert.equal(inIndex('magic1.txt'), 'magic neighbor baseline'),
  )
  check('newline filename restaged intact', () =>
    assert.equal(inIndex(newline), 'newline restaged'),
  )
  const afterWorktree = text('format.json')
  const afterIndex = inIndex('format.json')
  check('real Biome changes staged fixture', () => {
    assert.equal(beforeIndex, beforeWorktree)
    assert.notEqual(afterWorktree, beforeWorktree)
  })
  check('Biome output reaches index', () => {
    assert.equal(afterIndex, afterWorktree)
    assert.notEqual(afterIndex, beforeIndex)
  })
  check('normal A remains staged', () => assert.ok(status.includes('A\tnormal-added.txt')))
  check('normal M remains staged', () => assert.ok(status.includes('M\tkeep.txt')))
  check('rename remains staged', () =>
    assert.ok(status.includes('R100\trename-old.txt\trename-new.txt')),
  )
  check('D remains staged with indexed ignored paths', () =>
    assert.ok(status.includes('D\tgone.txt')),
  )

  console.log('== git diff failure is a hard error ==')
  const badIndex = join(cwd, 'not-an-index')
  mkdirSync(badIndex)
  const broken = spawnSync(process.execPath, bunArgs('biome-staged'), {
    ...opts,
    env: { ...env, GIT_INDEX_FILE: badIndex },
  })
  check('failing git diff --cached is not an empty list', () => {
    assert.equal(broken.signal, null)
    assert.equal(typeof broken.status, 'number')
    assert.notEqual(broken.status, 0)
  })

  check('non-UTF-8 staged path is named and refused without restaging', () => {
    const path = Buffer.from('raw-\xff.txt', 'latin1')
    const fullPath = Buffer.concat([Buffer.from(`${cwd}/`), path])
    writeFileSync(fullPath, 'staged bytes\n')
    execFileSync(
      'git',
      ['--literal-pathspecs', 'add', '--pathspec-from-file=-', '--pathspec-file-nul'],
      { ...opts, input: Buffer.concat([path, Buffer.from([0])]) },
    )
    const index = git('write-tree')
    writeFileSync(fullPath, 'unstaged bytes\n')
    const refused = spawnSync(process.execPath, bunArgs('biome-staged'), opts)
    assert.equal(refused.status, 1)
    assert.equal(refused.stdout, '')
    assert.equal(
      refused.stderr,
      String.raw`lefthook-biome-staged: cannot restage "raw-\377.txt" because its path is not valid UTF-8. Rename the file before committing.` +
        '\n',
    )
    assert.equal(git('write-tree'), index)
    assert.equal(readFileSync(fullPath, 'utf8'), 'unstaged bytes\n')
  })
} finally {
  rmSync(cwd, { recursive: true, force: true })
}
console.log(`== summary: ${passes} pass, ${failures} fail ==`)
process.exitCode = failures ? 1 : 0
if (!failures) console.log('lefthook-deletes: OK')
