import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { hermeticGitEnv } from './lib/hermetic-git'
import { createSuite, run, tempDir } from './lib/self-test'

const root = join(import.meta.dir, '../..')
const entry = [
  '--no-env-file',
  `--config=${root}/config/kit/bunfig.gates.toml`,
  '--no-install',
  join(import.meta.dir, 'dogfood-zero-edit.ts'),
]
const suite = createSuite('dogfood CLI')
const tmp = tempDir('kit-test-dogfood-')
const fixtureEnv = hermeticGitEnv({ ...process.env, XDG_RUNTIME_DIR: tmp, TMPDIR: tmp })

function git(tree: string, env: NodeJS.ProcessEnv, ...args: string[]) {
  const result = run('git', ['-C', tree, ...args], { env })
  assert.equal(result.code, 0, result.stderr)
  return result.stdout.trimEnd()
}

try {
  const tree = join(tmp, 'live')
  const gates = join(tree, 'scripts/kit')
  mkdirSync(gates, { recursive: true })
  git(tree, fixtureEnv, 'init', '-q')
  git(tree, fixtureEnv, 'remote', 'add', 'upstream', 'https://example.invalid/upstream')
  git(tree, fixtureEnv, 'remote', 'set-url', '--push', 'upstream', 'no_push')
  mkdirSync(join(tree, 'config/product'), { recursive: true })
  writeFileSync(join(tree, 'config/product/inheritance.json'), '{}\n')
  for (const name of ['check-zero-edit-zones.ts', 'check-banned-strings.ts']) {
    writeFileSync(join(gates, name), `console.log(${JSON.stringify(name)})\n`)
  }

  await suite.test('live no_push proof honors global and numbered Git URL rewrites', () => {
    const runProduct = (env: NodeJS.ProcessEnv) =>
      run(process.execPath, [...entry, '--generated-product', tree], { env, mergeOutput: true })
    const safe = runProduct(fixtureEnv)
    assert.equal(safe.code, 0, safe.stdout)
    assert.match(safe.stdout, /dogfood product: OK/)

    const replacement = 'https://example.invalid/rewritten'
    const rewrite = `url.${replacement}.insteadOf`
    const globalConfig = join(tmp, 'global.gitconfig')
    writeFileSync(globalConfig, `[url "${replacement}"]\n\tinsteadOf = no_push\n`)
    for (const [source, env] of [
      ['global', { ...fixtureEnv, GIT_CONFIG_GLOBAL: globalConfig }],
      [
        'numbered',
        {
          ...fixtureEnv,
          GIT_CONFIG_COUNT: '1',
          GIT_CONFIG_KEY_0: rewrite,
          GIT_CONFIG_VALUE_0: 'no_push',
        },
      ],
    ] as const) {
      assert.equal(git(tree, env, 'remote', 'get-url', '--push', 'upstream'), replacement)
      const rejected = runProduct(env)
      assert.equal(rejected.code, 1, `${source}: ${rejected.stdout}`)
      assert.ok(
        rejected.stdout.includes(`FAIL: upstream push URL must be 'no_push' (got: ${replacement})`),
        `${source}: ${rejected.stdout}`,
      )
      assert.doesNotMatch(rejected.stdout, /check-zero-edit-zones\.ts|check-banned-strings\.ts/)
    }
  })

  await suite.test('live Product refuses ambiguous cd operands before running gates', () => {
    const search = join(tmp, 'search')
    mkdirSync(join(search, 'live'), { recursive: true })
    symlinkSync(tree, join(tmp, '-'))
    const inspect = (args: string[], cdpath: string) =>
      run(process.execPath, [...entry, ...args], {
        cwd: tmp,
        env: { ...fixtureEnv, CDPATH: cdpath, OLDPWD: tree },
        mergeOutput: true,
      })
    for (const mode of [[], ['--generated-product']]) {
      const ambiguous = inspect([...mode, 'live'], search)
      assert.equal(ambiguous.code, 1, ambiguous.stdout)
      assert.equal(
        ambiguous.stdout.trimEnd(),
        'ambiguous under CDPATH: live; use ./live or an absolute path',
      )
      const dash = inspect([...mode, '-'], '')
      assert.equal(dash.code, 1, dash.stdout)
      assert.equal(dash.stdout.trimEnd(), 'ambiguous operand -; use ./- or an absolute path')
    }
    for (const [operand, cdpath] of [
      ['live', ''],
      ['./live', search],
      [tree, search],
      ['./-', search],
    ] as const) {
      const explicit = inspect(['--generated-product', operand], cdpath)
      assert.equal(explicit.code, 0, explicit.stdout)
      assert.match(explicit.stdout, /dogfood product: OK/)
    }
  })

  await suite.test('relative generated Product follows the logical cwd through a symlink', () => {
    const physical = join(tmp, 'physical/working')
    const logical = join(tmp, 'logical/working')
    mkdirSync(physical, { recursive: true })
    mkdirSync(join(tmp, 'logical'))
    symlinkSync(physical, logical)
    for (const [parent, push] of [
      ['physical', 'no_push'],
      ['logical', 'https://example.invalid/forbidden'],
    ]) {
      const product = join(tmp, parent, 'product')
      mkdirSync(join(product, 'scripts/kit'), { recursive: true })
      mkdirSync(join(product, 'config/product'), { recursive: true })
      writeFileSync(join(product, 'config/product/inheritance.json'), '{}\n')
      git(product, fixtureEnv, 'init', '-q')
      git(product, fixtureEnv, 'remote', 'add', 'upstream', 'https://example.invalid/upstream')
      git(product, fixtureEnv, 'remote', 'set-url', '--push', 'upstream', push)
      for (const name of ['check-zero-edit-zones.ts', 'check-banned-strings.ts']) {
        writeFileSync(join(product, 'scripts/kit', name), "console.log('wrong-product-gate')\n")
      }
    }
    const inspect = (pwd: string, operand = '../product', shellopts = '') =>
      run(process.execPath, [...entry, '--generated-product', operand], {
        cwd: physical,
        env: { ...fixtureEnv, PWD: pwd, SHELLOPTS: shellopts },
        mergeOutput: true,
      })
    const logicalProduct = inspect(logical)
    assert.equal(logicalProduct.code, 1, logicalProduct.stdout)
    assert.match(logicalProduct.stdout, /logical\/product/)
    assert.match(logicalProduct.stdout, /upstream push URL must be 'no_push'/)
    assert.doesNotMatch(logicalProduct.stdout, /wrong-product-gate|dogfood product: OK/)
    const stalePwd = inspect(join(tmp, 'logical'))
    assert.equal(stalePwd.code, 0, stalePwd.stdout)
    assert.match(stalePwd.stdout, /physical\/product/)

    symlinkSync(tree, join(physical, 'target'))
    const physicalMode = 'braceexpand:physical'
    const relative = inspect(logical, './target', physicalMode)
    assert.equal(relative.code, 1, relative.stdout)
    assert.equal(
      relative.stdout.trimEnd(),
      'ambiguous under SHELLOPTS=physical; use an absolute path without ..',
    )
    const absolute = inspect(logical, tree, physicalMode)
    assert.equal(absolute.code, 0, absolute.stdout)
    assert.match(absolute.stdout, /dogfood product: OK/)
  })

  if (process.platform === 'linux') {
    await suite.test('relative dogfood refuses malformed logical and stale PWD', () => {
      const cwd = join(tmp, 'raw-pwd')
      const product = join(cwd, 'physical/product')
      mkdirSync(join(cwd, 'physical/working'), { recursive: true })
      mkdirSync(join(product, 'scripts/kit'), { recursive: true })
      mkdirSync(join(product, 'config/product'), { recursive: true })
      writeFileSync(join(product, 'config/product/inheritance.json'), '{}\n')
      git(product, fixtureEnv, 'init', '-q')
      git(product, fixtureEnv, 'remote', 'add', 'upstream', 'https://example.invalid/upstream')
      git(product, fixtureEnv, 'remote', 'set-url', '--push', 'upstream', 'no_push')
      for (const name of ['check-zero-edit-zones.ts', 'check-banned-strings.ts']) {
        writeFileSync(join(product, 'scripts/kit', name), "await Bun.write('gate-ran', '')\n")
      }
      const setup = `
bad=$'\\xff'
mkdir -p "$bad"
ln -s "$PWD/physical/working" "$bad/working"
cp -R physical/product "$bad/product"
git -C "$bad/product" remote set-url --push upstream https://example.invalid/forbidden
`
      assert.equal(run('bash', ['-ec', setup], { cwd, env: fixtureEnv }).code, 0)
      const inspect = (stale: string, target: string) =>
        run(
          'bash',
          [
            '-ec',
            `base=$PWD; stale=$1; shift
cd -L -- "$base/"$'\\xff'/working
if [[ "$stale" == yes ]]; then export PWD="$base/"$'\\xff'/missing; fi
exec "$@"`,
            'dogfood-raw-pwd',
            stale,
            process.execPath,
            ...entry,
            '--generated-product',
            target,
          ],
          { cwd, env: fixtureEnv, mergeOutput: true },
        )
      for (const stale of ['no', 'yes']) {
        const result = inspect(stale, '../product')
        assert.equal(result.code, 1, result.stdout)
        assert.match(result.stdout, /PWD.*UTF-8|UTF-8.*PWD/)
        assert.ok(!existsSync(join(product, 'gate-ran')))
        const logical = Buffer.concat([Buffer.from(`${cwd}/`), Buffer.from([0xff])])
        assert.ok(!existsSync(Buffer.concat([logical, Buffer.from('/product/gate-ran')])))
      }
      const absolute = inspect('no', product)
      assert.equal(absolute.code, 0, absolute.stdout)
      assert.ok(existsSync(join(product, 'gate-ran')))
    })

    await suite.test('relative Product does not resolve into a U+FFFD neighbour', () => {
      const cwd = join(tmp, 'cwd')
      const neighbour = join(cwd, 'bad-\uFFFD/product')
      mkdirSync(join(neighbour, 'scripts/kit'), { recursive: true })
      git(neighbour, fixtureEnv, 'init', '-q')
      git(neighbour, fixtureEnv, 'remote', 'add', 'upstream', 'https://example.invalid/upstream')
      git(neighbour, fixtureEnv, 'remote', 'set-url', '--push', 'upstream', 'no_push')
      for (const gate of ['check-zero-edit-zones.ts', 'check-banned-strings.ts']) {
        writeFileSync(join(neighbour, 'scripts/kit', gate), "console.log('wrong-product-gate')\n")
      }
      const result = run(
        'bash',
        [
          '-ec',
          `bad=$'bad-\\xff'
mkdir -p "$bad/product"
git -C "$bad/product" init -q
cd "$bad"
exec "$@"`,
          'dogfood-raw-cwd',
          process.execPath,
          ...entry,
          'product',
        ],
        { cwd, env: fixtureEnv, mergeOutput: true },
      )
      assert.equal(result.code, 1, result.stdout)
      assert.match(result.stdout, /non-UTF-8 path/)
      assert.doesNotMatch(result.stdout, /wrong-product-gate|dogfood product: OK/)
    })
  }

  await suite.test(
    'parent-only SIGTERM interrupts held self-sim Git and cleans fixtures',
    async () => {
      const work = join(tmp, 'signal')
      const bin = join(work, 'bin')
      mkdirSync(bin, { recursive: true })
      const ready = join(work, 'git.pid')
      const gitTerminated = join(work, 'git.terminated')
      writeFileSync(
        join(bin, 'git'),
        `#!${process.execPath}
import { writeFileSync } from 'node:fs'
process.on('SIGTERM', () => {
  writeFileSync(${JSON.stringify(gitTerminated)}, 'SIGTERM')
  process.exit(143)
})
writeFileSync(${JSON.stringify(ready)}, String(process.pid))
setInterval(() => {}, 1000)
`,
        { mode: 0o700 },
      )
      const env = {
        ...fixtureEnv,
        PATH: `${bin}:${fixtureEnv.PATH}`,
        XDG_RUNTIME_DIR: work,
        TMPDIR: work,
      }
      const child = Bun.spawn([process.execPath, ...entry, '--self-sim'], {
        env,
        stdout: 'ignore',
        stderr: 'inherit',
      })
      const directories = () => readdirSync(work).filter((name) => name.startsWith('kit-'))
      function killHeldGit() {
        if (existsSync(gitTerminated) || !existsSync(ready)) return
        try {
          process.kill(Number(readFileSync(ready, 'utf8')), 'SIGKILL')
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
        }
      }
      try {
        const deadline = Date.now() + 2_000
        while (!existsSync(ready) && child.exitCode === null && Date.now() < deadline) {
          await Bun.sleep(10)
        }
        assert.ok(existsSync(ready), `Git did not enter its hold (dogfood exit ${child.exitCode})`)
        assert.ok(directories().some((name) => name.startsWith('kit-dogfood-')))
        process.kill(child.pid, 'SIGTERM')
        const { promise: timeout, reject } = Promise.withResolvers<never>()
        const timer = setTimeout(() => reject(new Error('dogfood did not exit promptly')), 2_000)
        try {
          assert.equal(await Promise.race([child.exited, timeout]), 143)
        } finally {
          clearTimeout(timer)
        }
        assert.equal(readFileSync(gitTerminated, 'utf8'), 'SIGTERM')
        assert.deepEqual(directories(), [])
      } finally {
        if (child.exitCode === null) {
          child.kill('SIGKILL')
          await child.exited
        }
        killHeldGit()
      }
    },
  )
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
await suite.finish()
