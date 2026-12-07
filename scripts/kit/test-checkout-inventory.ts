import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { checkInventoryRegressions } from './lib/checkout-inventory-test-cases'
import { checkoutInventory, isOverlayLive } from './lib/checkout-ls-files'
import { createGateLaunch } from './lib/gate-launch'
import { hermeticGitEnv } from './lib/hermetic-git'
import { createSuite, run, tempDir } from './lib/self-test'

const suite = createSuite('checkout inventory')
const gitEnv = hermeticGitEnv()
const tmp = tempDir('checkout-inventory.')
function git(cwd: string, ...args: string[]) {
  const { code, stdout, stderr } = run('git', args, { cwd, env: gitEnv })
  assert.equal(code, 0, stdout + stderr)
}
const identity = ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com']
const commit = (dir: string) => git(dir, ...identity, 'commit', '-qm', 'seed')
try {
  await suite.test('checkout listing classifies Git and working-tree state matrix', async () => {
    function fixture(name: string) {
      const dir = join(tmp, `matrix-${name}`)
      mkdirSync(join(dir, 'nested'), { recursive: true })
      git(dir, 'init', '-q')
      writeFileSync(join(dir, '.gitignore'), 'ignored\n')
      writeFileSync(join(dir, 'file'), 'original')
      writeFileSync(join(dir, 'ignored'), 'ignored but tracked')
      writeFileSync(join(dir, 'nested/old'), 'original')
      git(dir, 'add', '-f', '--', '.gitignore', 'file', 'ignored', 'nested/old')
      commit(dir)
      return dir
    }
    async function entries(dir: string) {
      return new Map(
        (await checkoutInventory(dir, { untracked: true }, gitEnv)).map((entry) => [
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
    assert.deepEqual((await entries(unchanged)).get('file'), {
      path: 'file',
      kind: 'live',
      type: 'file',
    })
    writeFileSync(join(unchanged, 'file'), 'modified')
    assert.equal((await entries(unchanged)).get('file')?.kind, 'live')
    git(unchanged, 'update-index', '--chmod=+x', '--', 'file')
    assert.equal((await entries(unchanged)).get('file')?.kind, 'live')
    writeFileSync(join(unchanged, 'added'), 'new')
    git(unchanged, 'add', '--', 'added')
    assert.equal((await entries(unchanged)).get('added')?.kind, 'live')
    rmSync(join(unchanged, 'added'))
    const stagedEntry = (await checkoutInventory(unchanged, { untracked: true }, gitEnv)).find(
      (entry) => entry.path === 'added',
    )
    assert.equal(stagedEntry?.headMode, undefined)
    assert.deepEqual(stagedEntry?.indexModes, ['100644'])
    assert.equal(stagedEntry?.type, 'missing')
    assert.equal((await entries(unchanged)).get('added')?.kind, 'index-only')
    const moved = fixture('staged-move')
    git(moved, 'mv', 'file', 'moved')
    assert.equal((await entries(moved)).get('file')?.kind, 'head-only')
    assert.equal((await entries(moved)).get('moved')?.kind, 'live')
    const unstaged = fixture('unstaged-move')
    renameSync(join(unstaged, 'file'), join(unstaged, 'moved'))
    assert.equal((await entries(unstaged)).get('file')?.kind, 'head-only')
    assert.equal((await entries(unstaged)).get('moved')?.kind, 'live')
    const removed = fixture('removed')
    git(removed, 'rm', '-q', '--', 'file')
    assert.equal((await entries(removed)).get('file')?.kind, 'head-only')
    git(removed, 'rm', '-q', '--cached', '--', 'ignored')
    assert.deepEqual((await entries(removed)).get('ignored'), {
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
      assert.equal((await entries(fileDir)).get('file')?.kind, 'head-only')
      assert.equal((await entries(fileDir)).get('file/new')?.kind, 'live')
      const dirFile = fixture(`dir-file-${staged}`)
      rmSync(join(dirFile, 'nested'), { recursive: true })
      writeFileSync(join(dirFile, 'nested'), 'new')
      if (staged) git(dirFile, 'add', '-A')
      assert.equal((await entries(dirFile)).get('nested/old')?.kind, 'head-only')
      if (staged) assert.equal((await entries(dirFile)).get('nested')?.kind, 'live')
    }
  })
  await suite.test('checkout inventory refuses failed or unterminated Git listings', async () => {
    const dir = join(tmp, 'inventory-errors')
    mkdirSync(dir)
    const fakeGit = join(dir, 'git')
    writeFileSync(fakeGit, '#!/bin/sh\ncase "$*" in *rev-parse*) exit 1;; *) exit 7;; esac\n', {
      mode: 0o755,
    })
    await assert.rejects(() => checkoutInventory(dir, { git: fakeGit }, gitEnv), /failed/)
    writeFileSync(
      fakeGit,
      '#!/bin/sh\ncase "$*" in *rev-parse*) exit 1;; *) printf unterminated;; esac\n',
    )
    await assert.rejects(
      () => checkoutInventory(dir, { git: fakeGit }, gitEnv),
      /unterminated path/,
    )
  })
  await suite.test('unscoped provenance retains only matching modes', async () => {
    const dir = join(tmp, 'scoped-provenance')
    mkdirSync(join(dir, 'packages/demo/src'), { recursive: true })
    git(dir, 'init', '-q')
    writeFileSync(join(dir, 'packages/demo/src/file.ts'), 'export {}')
    git(dir, 'add', '--', 'packages')
    commit(dir)
    writeFileSync(join(dir, 'outside'), 'existing')
    const fakeGit = join(tmp, 'scoped-git')
    writeFileSync(
      fakeGit,
      `#!/bin/sh
case " $* " in
  *" --stage "*) case " $* " in *" -- "*) exit 42;; esac;;
esac
exec git "$@"
`,
      { mode: 0o755 },
    )
    for (const pathspecs of [['*.ts'], ['packages/*/src/*.ts']]) {
      const [entry] = await checkoutInventory(dir, { git: fakeGit, pathspecs }, gitEnv)
      assert.equal(entry?.path, 'packages/demo/src/file.ts')
      assert.equal(entry?.headMode, '100644')
      assert.deepEqual(entry?.indexModes, ['100644'])
    }
    writeFileSync(
      fakeGit,
      `#!/bin/sh
case " $* " in
  *" --stage "*) bun -e 'const {writeSync}=require("node:fs"); const b=Buffer.from(("H 100644 123 0\\toutside\\0").repeat(2048)); for(let i=0;i<1500;i++) for(let n=0;n<b.length;) n+=writeSync(1,b,n,b.length-n)' ;;
esac
exec git "$@"
`,
    )
    const [entry] = await checkoutInventory(dir, { git: fakeGit, pathspecs: ['packages'] }, gitEnv)
    assert.equal(entry?.headMode, '100644')
    assert.deepEqual(entry?.indexModes, ['100644'])
  })
  await suite.test('colliding raw paths keep the last HEAD mode for scanner policy', async () => {
    const dir = join(tmp, 'raw-paths')
    mkdirSync(join(dir, 'packages/demo/src'), { recursive: true })
    mkdirSync(join(dir, 'apps/example-api'), { recursive: true })
    mkdirSync(join(dir, 'config/kit'), { recursive: true })
    git(dir, 'init', '-q')
    writeFileSync(join(dir, '.gitignore'), '*\n')
    writeFileSync(join(dir, 'config/kit/import-boundary-exemptions.txt'), '# none\n')
    writeFileSync(
      join(dir, 'config/kit/zero-edit-zones.json'),
      '{"protected_prefixes":["apps/example-api/"]}\n',
    )
    writeFileSync(join(dir, 'apps/example-api/package.json'), '{"name":"@kit/example-api"}\n')
    writeFileSync(join(dir, 'payload.bin'), "import { api } from '@kit/example-api'\n// \x231234\n")
    const path = 'packages/demo/src/a\uFFFD.ts'
    symlinkSync('../../../payload.bin', join(dir, path))
    git(dir, 'add', '-f', '--', '.gitignore', 'config', 'packages', 'apps')
    const opts = { cwd: dir, env: gitEnv }
    const blob = run('git', ['hash-object', '-w', '--stdin'], { ...opts, stdin: 'ordinary file\n' })
    assert.equal(blob.code, 0, blob.stderr)
    const name = 'packages/demo/src/a\x80.ts\0'
    const input = Buffer.from(`100644 ${blob.stdout.trim()}\t${name}`, 'latin1')
    const update = spawnSync('git', ['update-index', '-z', '--index-info'], { ...opts, input })
    assert.equal(update.status, 0, update.stderr.toString())
    commit(dir)
    git(dir, 'rm', '-r', '-q', '--cached', '--', 'packages')
    const entry = (await checkoutInventory(dir, { untracked: true }, gitEnv)).find(
      (item) => item.path === path,
    )
    assert.equal(entry?.headMode, '120000')
    assert.equal(entry?.type, 'symlink')
    assert.equal(entry?.listedWithoutHead, false)
    assert.ok(entry && isOverlayLive(entry))
    const root = resolve(import.meta.dir, '../..')
    for (const [file, rootVariable, marker] of [
      ['check-import-boundaries.ts', 'IMPORT_BOUNDARY_ROOT', 'R1'],
      ['check-qualified-refs.ts', 'QUALIFIED_REFS_ROOT', 'bare issue reference'],
    ]) {
      const scanner = join(root, 'scripts/kit', file)
      const launch = createGateLaunch(root, scanner)
      const result = run('bun', [...launch.flags, scanner], {
        env: { ...gitEnv, [rootVariable]: dir },
        mergeOutput: true,
      })
      assert.equal(result.code, 1, result.stdout)
      assert.ok(result.stdout.includes(marker), result.stdout)
    }
  })
  suite.test('qualified refs filters excluded paths before probing their live type', () => {
    const dir = join(tmp, 'excluded-loops')
    mkdirSync(join(dir, 'binary'), { recursive: true })
    mkdirSync(join(dir, 'migrations'), { recursive: true })
    git(dir, 'init', '-q')
    writeFileSync(join(dir, 'binary/data.bin'), 'data')
    writeFileSync(join(dir, 'migrations/old.sql'), 'data')
    git(dir, 'add', '--', 'binary/data.bin', 'migrations/old.sql')
    for (const name of ['binary', 'migrations']) {
      rmSync(join(dir, name), { recursive: true })
      symlinkSync(name, join(dir, name))
    }
    const root = resolve(import.meta.dir, '../..')
    const scanner = join(root, 'scripts/kit/check-qualified-refs.ts')
    const launch = createGateLaunch(root, scanner)
    const result = run('bun', [...launch.flags, scanner], {
      env: { ...gitEnv, QUALIFIED_REFS_ROOT: dir },
      mergeOutput: true,
    })
    assert.equal(result.code, 0, result.stdout)
    assert.match(result.stdout, /check-qualified-refs: OK/)
  })
  suite.test('inherited Git pathspec modes preserve scanner verdicts', () => {
    const dir = join(tmp, 'pathspec-env')
    mkdirSync(join(dir, 'config/kit'), { recursive: true })
    mkdirSync(join(dir, 'packages/core/src'), { recursive: true })
    mkdirSync(join(dir, 'scripts/kit'), { recursive: true })
    writeFileSync(join(dir, 'config/kit/import-boundary-exemptions.txt'), '# none\n')
    mkdirSync(join(dir, 'apps/example-api'), { recursive: true })
    mkdirSync(join(dir, 'apps/example-api/src/routes'), { recursive: true })
    writeFileSync(join(dir, 'apps/example-api/src/routes/keep.ts'), 'export {}\n')
    writeFileSync(
      join(dir, 'apps/example-api/package.json'),
      '{"name":"@kit/example-api","scripts":{"typecheck":"tsc --noEmit -p tsconfig.json"}}',
    )
    writeFileSync(join(dir, 'apps/example-api/tsconfig.json'), '{"include":["src"]}')
    writeFileSync(
      join(dir, 'config/kit/zero-edit-zones.json'),
      JSON.stringify({
        protected_prefixes: ['apps/example-api/'],
        omittable_apps: [],
      }),
    )
    writeFileSync(join(dir, 'packages/core/src/index.ts'), 'export const ok = 1\n')
    writeFileSync(join(dir, 'packages/core/src/keep.ts'), 'export {}\n')
    writeFileSync(join(dir, 'scripts/kit/covered.ts'), 'export const ok = 1\n')
    writeFileSync(
      join(dir, 'tsconfig.json'),
      '{"include":["packages/**/*.ts","scripts/**/*.ts"]}\n',
    )
    git(dir, 'init', '-q')
    git(dir, 'add', '-A')
    commit(dir)
    const root = resolve(import.meta.dir, '../..')
    for (const [file, rootVariable] of [
      ['check-import-boundaries.ts', 'IMPORT_BOUNDARY_ROOT'],
      ['check-tsconfig-orphans.ts', 'TSCONFIG_ORPHANS_ROOT'],
    ]) {
      const scanner = join(root, 'scripts/kit', file)
      const launch = createGateLaunch(root, scanner)
      const scan = (extra: Record<string, string>) =>
        run('bun', [...launch.flags, scanner], {
          env: { ...gitEnv, [rootVariable]: dir, ...extra },
          mergeOutput: true,
        })
      const baseline = scan({})
      assert.equal(baseline.code, 0, baseline.stdout)
      for (const name of ['GIT_GLOB_PATHSPECS', 'GIT_ICASE_PATHSPECS']) {
        const result = scan({ [name]: '1' })
        assert.equal(result.code, baseline.code, `${name}: ${result.stdout}`)
      }
    }
    checkInventoryRegressions(suite, dir, root, gitEnv)
  })
  await suite.finish()
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
