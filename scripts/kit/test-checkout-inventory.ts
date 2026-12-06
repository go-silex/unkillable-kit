import assert from 'node:assert/strict'
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { checkoutInventory, isOverlayLive } from './lib/checkout-ls-files'
import { hermeticGitEnv } from './lib/hermetic-git'
import { createSuite, run, tempDir } from './lib/self-test'

const suite = createSuite('checkout inventory')
const gitEnv = hermeticGitEnv()
const tmp = tempDir('checkout-inventory.')
function git(cwd: string, ...args: string[]) {
  const { code, stdout, stderr } = run('git', args, { cwd, env: gitEnv })
  assert.equal(code, 0, stdout + stderr)
}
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
      return new Map(
        checkoutInventory(dir, { untracked: true }, gitEnv).map((entry) => [
          entry.path,
          {
            path: entry.path,
            kind: isOverlayLive(entry) ? 'live' : entry.headMode ? 'head-only' : 'index-only',
            ...(isOverlayLive(entry) ? { type: entry.type } : {}),
          },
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
    const stagedEntry = checkoutInventory(unchanged, { untracked: true }, gitEnv).find(
      (entry) => entry.path === 'added',
    )
    assert.equal(stagedEntry?.headMode, undefined)
    assert.deepEqual(stagedEntry?.indexModes, ['100644'])
    assert.equal(stagedEntry?.type, 'missing')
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
  suite.test('checkout inventory refuses failed or unterminated Git listings', () => {
    const dir = join(tmp, 'inventory-errors')
    mkdirSync(dir)
    const fakeGit = join(dir, 'git')
    writeFileSync(fakeGit, '#!/bin/sh\ncase "$*" in *rev-parse*) exit 1;; *) exit 7;; esac\n', {
      mode: 0o755,
    })
    assert.throws(() => checkoutInventory(dir, { git: fakeGit }, gitEnv), /failed/)
    writeFileSync(
      fakeGit,
      '#!/bin/sh\ncase "$*" in *rev-parse*) exit 1;; *) printf unterminated;; esac\n',
    )
    assert.throws(() => checkoutInventory(dir, { git: fakeGit }, gitEnv), /unterminated path/)
  })
  suite.finish()
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
