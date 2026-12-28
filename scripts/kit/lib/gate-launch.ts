import assert from 'node:assert/strict'
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'
import { hermeticGitEnv } from './hermetic-git'
import { chomp, run, type SelfTestSuite } from './self-test'

export function createGateLaunch(root: string, scanner: string) {
  const name = relative(root, scanner)
  const { scripts = {} } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
    scripts?: Record<string, string>
  }
  const sets = new Set<string>()
  for (const script of Object.values(scripts)) {
    for (const segment of script.split('&&')) {
      const words = segment.trim().split(/\s+/)
      if (words.at(-1) !== name) continue
      assert.equal(words[0], 'bun', `package.json launches ${name} without bun: ${segment.trim()}`)
      sets.add(words.slice(1, words.at(-2) === 'run' ? -2 : -1).join(' '))
    }
  }
  assert.equal(
    sets.size,
    1,
    `package.json must launch ${name} with one set of flags, found ${sets.size}`,
  )
  const flags = [...sets]
    .join('')
    .split(' ')
    .filter(Boolean)
    // The checkout's preload isolates the suite itself. Fixture children run
    // from other trees, with an explicitly prepared environment instead.
    .filter(
      (flag, index, all) =>
        flag !== '--preload' && !flag.startsWith('--preload=') && all[index - 1] !== '--preload',
    )
    .map((flag) =>
      flag.startsWith('--config=') && !flag.startsWith('--config=/')
        ? `--config=${join(root, flag.slice('--config='.length))}`
        : flag,
    )

  return {
    flags,
    assertYamlDependency(suite: SelfTestSuite, script: string, diagnostic: string) {
      const env = hermeticGitEnv()
      env.NODE_PATH = ''
      delete env.BUN_OPTIONS
      const tracked = run('git', ['-C', root, 'ls-files', '-z', '--deduplicate'], { env })
      assert.equal(tracked.code, 0, tracked.stderr)
      const paths = tracked.stdout.split('\0').filter(Boolean)

      function withoutInstall(prefix: string, test: (fixture: string) => void) {
        // Do not inherit TMPDIR: it can sit under a tree with installed dependencies.
        const fixture = mkdtempSync(join(process.env.XDG_RUNTIME_DIR || '/tmp', prefix))
        try {
          for (const path of paths) {
            const source = join(root, path)
            // A tracked file may be a pending worktree deletion.
            if (!lstatSync(source, { throwIfNoEntry: false })) continue
            const target = join(fixture, path)
            mkdirSync(dirname(target), { recursive: true })
            cpSync(source, target, { verbatimSymlinks: true })
          }
          // Untracked share of the stack walker: the copied scanner imports it.
          const stackKeys = join(root, 'scripts/kit/lib/stack-bun-keys.ts')
          if (existsSync(stackKeys)) {
            const target = join(fixture, 'scripts/kit/lib/stack-bun-keys.ts')
            mkdirSync(dirname(target), { recursive: true })
            cpSync(stackKeys, target)
          }
          test(fixture)
        } finally {
          rmSync(fixture, { recursive: true, force: true })
        }
      }

      const strace = Bun.which('strace')
      suite.test(`${script}-requires-install`, () => {
        assert.ok(flags.includes('--no-install'), `${script} launcher must pass --no-install`)
        withoutInstall('gate-launch.', (fixture) => {
          const cache = join(fixture, 'cache')
          mkdirSync(cache)
          const isolated = { ...env, BUN_INSTALL_CACHE_DIR: cache }
          const resolution = run(
            'bun',
            [
              '--no-env-file',
              '--no-install',
              '-e',
              `
const { createRequire } = require('node:module')
const requireYaml = createRequire(process.cwd() + '/packages/flows/package.json')
try {
  process.stdout.write(requireYaml.resolve('yaml'))
  process.exit(1)
} catch (error) {
  if (error && typeof error === 'object' && error.code === 'MODULE_NOT_FOUND') process.exit(0)
  console.error(error)
  process.exit(2)
}`,
            ],
            { cwd: fixture, env: isolated, mergeOutput: true },
          )
          assert.equal(resolution.code, 0, resolution.stdout)
          assert.equal(resolution.stdout, '')

          const trace = join(fixture, 'network.trace')
          const args = ['run', script]
          const result = run(
            strace ?? 'bun',
            strace ? ['-f', '-e', 'trace=network', '-o', trace, 'bun', ...args] : args,
            {
              cwd: fixture,
              env: {
                ...isolated,
                HTTP_PROXY: 'http://127.0.0.1:9',
                HTTPS_PROXY: 'http://127.0.0.1:9',
                ALL_PROXY: 'http://127.0.0.1:9',
                NO_PROXY: '',
              },
              mergeOutput: true,
            },
          )
          const { code, stdout } = result
          assert.notEqual(code, 0, stdout)
          assert.equal(stdout.split('\n').filter((line) => line === diagnostic).length, 1, stdout)
          assert.ok(!existsSync(join(fixture, 'node_modules')), 'created node_modules')
          assert.ok(
            !readdirSync(cache, { recursive: true, withFileTypes: true }).some((entry) =>
              entry.isFile(),
            ),
            'created cache files',
          )
          assert.doesNotMatch(stdout, /Cannot find package|^\s*at .*\(/m)
          if (strace) assert.doesNotMatch(readFileSync(trace, 'utf8'), /AF_INET6?/)
        })
      })

      suite.test(`${script}-yaml-initialization-error`, () => {
        withoutInstall('gate-launch-init.', (fixture) => {
          const module = join(fixture, 'node_modules/yaml')
          const initError = "Cannot find package 'yaml' during installed package initialization"
          mkdirSync(module, { recursive: true })
          writeFileSync(
            join(module, 'package.json'),
            '{"name":"yaml","version":"0.0.0-test","main":"index.js"}\n',
          )
          writeFileSync(
            join(module, 'index.js'),
            `const error = new Error(${JSON.stringify(initError)})\nerror.code = 'E_YAML_INIT'\nthrow error\n`,
          )
          const { code, stdout } = run('bun', ['run', script], {
            cwd: fixture,
            env,
            mergeOutput: true,
          })
          assert.notEqual(code, 0, stdout)
          assert.ok(stdout.includes(initError), stdout)
          assert.ok(!stdout.includes(diagnostic), stdout)
        })
      })
    },
    assertLaunch(
      suite: SelfTestSuite,
      tmp: string,
      variable: string,
      stolen: string,
      marker: string,
    ) {
      const base = join(tmp, 'gate launch')
      const env = hermeticGitEnv()
      delete env.BUN_OPTIONS
      delete env[variable]
      for (const channel of ['clean', 'env', 'bunfig'])
        mkdirSync(join(base, channel), { recursive: true })
      writeFileSync(join(base, 'env', '.env'), `${variable}=${JSON.stringify(stolen)}\n`)
      const preload = join(base, 'bunfig', 'steal.ts')
      writeFileSync(
        preload,
        `process.env[${JSON.stringify(variable)}] = ${JSON.stringify(stolen)}\n`,
      )
      writeFileSync(join(base, 'bunfig', 'bunfig.toml'), `preload = [${JSON.stringify(preload)}]\n`)
      const launch = (channel: string, args: string[]) =>
        run('bun', [...args, scanner], { cwd: join(base, channel), env, mergeOutput: true })
      const clean = launch('clean', flags)
      for (const channel of ['env', 'bunfig']) {
        suite.test(`gate-launch-${channel}`, () => {
          const closed = launch(channel, flags)
          const open = launch(
            channel,
            flags.filter((flag) =>
              channel === 'env' ? flag !== '--no-env-file' : !flag.startsWith('--config='),
            ),
          )
          const baseline = chomp(clean.stdout)
          assert.ok(baseline.includes(`${basename(scanner, '.ts')}: `), baseline)
          assert.equal(closed.code, clean.code, closed.stdout)
          assert.equal(chomp(closed.stdout), baseline)
          assert.ok(open.stdout.includes(marker), open.stdout)
          assert.notEqual(chomp(open.stdout), baseline)
        })
      }
    },
  }
}
