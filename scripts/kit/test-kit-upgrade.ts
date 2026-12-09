#!/usr/bin/env bun
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { createGateLaunch } from './lib/gate-launch'
import { readKitRoster } from './lib/kit-apps'
import { lifecycleFixtures } from './lib/lifecycle-self-test'
import { copyLoader } from './lib/omission-fixture'
import { chomp, run } from './lib/self-test'

const root = resolve(import.meta.dirname, '../..')
const upgradeScript = 'scripts/kit/kit-upgrade.ts'
const flags = createGateLaunch(root, join(root, upgradeScript)).flags.map((flag) =>
  flag.startsWith('--config=') ? `--config=${relative(root, flag.slice(9))}` : flag,
)
const lockScript = 'scripts/kit/check-lock-ranges.ts'
const provenanceScript = 'scripts/kit/check-lock-provenance.ts'
const zeroScript = 'scripts/kit/check-zero-edit-zones.ts'
const zonesFile = 'config/kit/zero-edit-zones.json'
const omissionFile = 'config/product/omitted-kit-apps.json'
const demo = 'apps/demo'
const rewriteLock = ['--no-env-file', 'install', '--lockfile-only', '--offline', '--ignore-scripts']
const gateConfig = 'config/kit/bunfig.gates.toml'
const gitExe = Bun.which('git')
assert.ok(gitExe)

type CommandResult = { code: number; stdout: string; stderr: string }

await lifecycleFixtures(
  import.meta.path,
  root,
  'kit upgrade fixtures',
  async (tmp, suite, fixtureEnv) => {
    const env: NodeJS.ProcessEnv = {
      ...fixtureEnv,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
      KIT_UPGRADE_HARNESS_SENTINEL: join(tmp, 'harness-sentinel'),
      KIT_UPGRADE_BUN: join(tmp, 'fixture-bun'),
    }
    writeFileSync(join(tmp, 'harness-sentinel'), '')
    writeFileSync(
      join(tmp, 'fixture-bun'),
      `#!${process.execPath}
import { appendFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
const args = process.argv.slice(2)
appendFileSync(process.env.KIT_UPGRADE_TEST_LOG, args.join(' ') + '\\n')
const install = args[0] === 'install' && args[1] === '--frozen-lockfile'
const check = args[0] === 'run' && args[1] === 'lock-ranges:check'
if ((install && process.env.FAIL_FROZEN === '1') || (check && process.env.FAIL_LOCK === '1')) process.exit(1)
const zero = args[0] === 'run' && args[1] === 'zero-edit'
const rewrite = args.includes('--offline')
const provenance = args[0] === 'run' && args[1] === 'lock-provenance:check'
if (provenance && process.env.FAIL_PROVENANCE === '1') process.exit(1)
if ((process.env.REAL_LOCK === '1' && (install || check || rewrite || provenance)) || (process.env.REAL_ZERO_EDIT === '1' && zero)) {
  const script = check ? '${lockScript}' : provenance ? '${provenanceScript}' : zero ? '${zeroScript}' : undefined
  const result = spawnSync(process.execPath, script ? [...${JSON.stringify(flags)}, 'run', script] : args, { stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.signal) process.kill(process.pid, result.signal)
  if (check && result.status === 0 && process.env.DIRTY_AFTER_CHECK === '1') appendFileSync('bun.lock', '\\n')
  process.exitCode = result.status ?? 1
}
`,
      { mode: 0o755 },
    )

    let dir = ''
    let seed = ''
    let product = ''
    let remote = ''
    const inherit = 'config/product/inheritance.json'
    const upstream = 'refs/remotes/upstream/main'
    const status = () => pg('status', '--porcelain')
    const head = () => pg('rev-parse', 'HEAD')
    const fetch = () => pg('fetch', '-q', 'upstream')
    const mergeHead = () => existsSync(join(product, '.git/MERGE_HEAD'))
    const parents = () => pg('rev-list', '--parents', '-n', '1', 'HEAD').split(/\s+/).length

    function write(base: string, path: string, bytes: string, mode?: number) {
      const dest = join(base, path)
      mkdirSync(dirname(dest), { recursive: true })
      writeFileSync(dest, bytes, { mode })
    }
    function git(
      cwd: string,
      args: string[],
      options: { env?: NodeJS.ProcessEnv; stdin?: string } = {},
    ) {
      return run('git', args, { cwd, env: { ...env, ...options.env }, stdin: options.stdin })
    }
    function passed(result: CommandResult) {
      assert.equal(result.code, 0, result.stdout + result.stderr)
      return chomp(result.stdout)
    }
    const sg = (...args: string[]) => passed(git(seed, args))
    const pg = (...args: string[]) => passed(git(product, args))
    function copyFixture(path: string, dest = seed) {
      mkdirSync(dirname(join(dest, path)), { recursive: true })
      copyFileSync(join(root, path), join(dest, path))
    }
    function initProduct() {
      pg('remote', 'rename', 'origin', 'upstream')
      pg('remote', 'add', 'origin', 'product')
      write(product, inherit, `{"version":1,"upstreamCommit":"${head()}"}\n`)
      pg('add', inherit)
      pg('commit', '-qm', 'product')
    }
    function fixture(name: string, hoist = false, plant?: () => void, graphPackages = false) {
      dir = join(tmp, name)
      seed = join(dir, 'seed')
      product = join(dir, 'product')
      remote = join(dir, 'upstream.git')
      mkdirSync(seed, { recursive: true })
      mkdirSync(join(seed, '.github/workflows'), { recursive: true })
      if (hoist) {
        passed(
          run(
            'bun',
            [
              ...flags.map((flag) =>
                flag.startsWith('--config=') ? `--config=${join(root, gateConfig)}` : flag,
              ),
              join(root, 'scripts/kit/lib/build-hoist-fixture.ts'),
              seed,
              join(tmp, 'cache'),
              join(root, lockScript),
              ...(graphPackages ? ['--with-graph-packages'] : []),
            ],
            { cwd: tmp, env },
          ),
        )
        write(seed, '.gitignore', 'node_modules/\n.pkg/\n.hermetic-home/\n')
        for (const path of [
          'node_modules',
          '.pkg',
          '.hermetic-home',
          'apps/a/node_modules',
          'apps/b/node_modules',
        ]) {
          rmSync(join(seed, path), { recursive: true, force: true })
        }
        copyFixture(lockScript)
        // lock-ranges:check reads omitted Kit Apps through the loader (ADR-0027 open point 4).
        for (const lib of ['materialize-tree', 'omitted-lock-rows'])
          copyFixture(`scripts/kit/lib/${lib}.ts`)
        write(seed, gateConfig, '')
        const pkg = JSON.parse(readFileSync(join(seed, 'package.json'), 'utf8'))
        pkg.scripts = {
          ...pkg.scripts,
          'lock-ranges:check': `bun ${flags.join(' ')} run ${lockScript}`,
          'zero-edit': 'bun -e "process.exit(0)"',
        }
        write(seed, 'package.json', `${JSON.stringify(pkg, null, 2)}\n`)
      } else {
        copyFixture(gateConfig)
        write(seed, 'package.json', '{"packageManager":"bun@1.0"}\n')
        write(seed, 'bun.lock', 'lock\n')
        write(seed, 'CHANGELOG.md', '# Changelog\n')
        write(seed, '.dev/stack.yml', 'release:\n  model: trunk\n  component: unkillable-kit\n')
        write(seed, 'LICENSE', 'upstream-license\n')
      }
      copyFixture(upgradeScript)
      for (const lib of ['kit-upgrade-omissions', 'omitted-lock-rows'])
        copyFixture(`scripts/kit/lib/${lib}.ts`)
      copyLoader(root, seed)
      // The hoist fixture's apps/c is its one Kit App, for the lock-ranges loader.
      const roster = hoist ? ',"protected_prefixes":["apps/c/"],"omittable_apps":[]' : ''
      write(
        seed,
        'config/kit/zero-edit-zones.json',
        `{"version":1,"kit_origin_allowlist":["kit"]${roster}}\n`,
      )
      plant?.()
      sg('init', '-q', '-b', 'main')
      sg('add', '.')
      sg('commit', '-qm', 'initial')
      sg('clone', '-q', '--bare', seed, remote)
      sg('clone', '-q', remote, product)
      initProduct()
    }
    function push(...args: string[]) {
      sg('push', '-q', remote, ...(args.length ? args : ['main']))
    }
    function advance() {
      write(seed, 'change', 'updated\n')
      sg('add', '.')
      sg('commit', '-qm', 'update')
      push()
    }
    function upgrade(args: string[] = [], extra: NodeJS.ProcessEnv = {}) {
      return run('bun', [...flags, upgradeScript, ...args], {
        cwd: product,
        env: { ...env, KIT_UPGRADE_TEST_LOG: join(dir, 'bun.log'), ...extra },
        mergeOutput: true,
      })
    }
    function refused(result: CommandResult, notice?: RegExp, expected?: number) {
      if (expected !== undefined) assert.equal(result.code, expected, result.stdout)
      else assert.notEqual(result.code, 0, result.stdout)
      if (notice) assert.match(result.stdout, notice)
      return result.stdout
    }
    function snapshot() {
      const fetchHead = join(product, '.git/FETCH_HEAD')
      return {
        status: status(),
        refs: pg('for-each-ref'),
        index: readFileSync(join(product, '.git/index')),
        objects: pg('count-objects', '-v'),
        fetchHead: existsSync(fetchHead) ? readFileSync(fetchHead) : null,
      }
    }
    function wrappedGit(body: string) {
      write(
        dir,
        'bin/git',
        `#!${process.execPath}
import { spawnSync } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
${body}
const result = spawnSync(${JSON.stringify(gitExe)}, args, { stdio: 'inherit' })
if (result.error) throw result.error
if (result.signal) process.kill(process.pid, result.signal)
process.exitCode = result.status ?? 1
`,
        0o755,
      )
      return { PATH: `${join(dir, 'bin')}:${env.PATH}` }
    }

    function writeZones(apps: string[], omittable = apps) {
      const zones = JSON.parse(readFileSync(join(root, zonesFile), 'utf8'))
      zones.protected_prefixes = [
        ...zones.protected_prefixes.filter((path: string) => !path.startsWith('apps/')),
        ...apps.map((app) => `apps/${app}/`),
      ]
      zones.omittable_apps = omittable
      write(seed, zonesFile, `${JSON.stringify(zones)}\n`)
    }

    function generateLock(cwd: string) {
      passed(run('bun', rewriteLock, { cwd, env }))
    }

    function writeOmittedManifest(
      version = '1.0.0',
      withLock = false,
      aliasVersion = '1.0.0',
      alias = 'kit-alias',
    ) {
      const dependencies = {
        '@kit/core': 'workspace:*',
        ...(withLock ? { 'kit-pin': '1.0.0', [alias]: `npm:kit-pin@${aliasVersion}` } : {}),
      }
      write(
        seed,
        `${demo}/package.json`,
        `${JSON.stringify({ name: '@kit/demo', version, dependencies })}\n`,
      )
    }

    type LockFixtureOptions = {
      manifests?: () => void
      lock?: () => void
      graphPackages?: boolean
    }

    function plantLockFixture(keepLowHoisted: boolean, options: LockFixtureOptions) {
      for (const path of [
        lockScript,
        provenanceScript,
        'scripts/kit/check-release-age-excludes.ts',
        'scripts/kit/lib/materialize-tree.ts',
      ])
        copyFixture(path)
      const manifest = JSON.parse(readFileSync(join(seed, 'package.json'), 'utf8'))
      // Reuse the warmed loopback registry and make kit-pin 1.0.0 exclusive to the omitted App.
      if (!keepLowHoisted) write(seed, 'apps/b/package.json', '{"name":"b"}\n')
      write(
        seed,
        'package.json',
        `${JSON.stringify({
          ...manifest,
          workspaces: ['apps/*', 'packages/*'],
          dependencies: { ...manifest.dependencies, '@kit/core': 'workspace:*' },
        })}\n`,
      )
      for (const file of readdirSync(join(root, 'scripts/kit/lock-provenance')))
        if (file.endsWith('.ts') && !file.startsWith('test-'))
          copyFixture(`scripts/kit/lock-provenance/${file}`)
      options.manifests?.()
      generateLock(seed)
      pinFixtureSources()
      options.lock?.()
      if (keepLowHoisted) keepLowHoistedLock(seed)
    }

    function pinFixtureSources() {
      const lock = Bun.JSONC.parse(readFileSync(join(seed, 'bun.lock'), 'utf8'))
      assert.ok(lock && typeof lock === 'object' && 'packages' in lock && lock.packages)
      const rows = new Map<string, { id: string; url: string; integrity: string }>()
      for (const row of Object.values(lock.packages)) {
        if (Array.isArray(row) && typeof row[0] === 'string' && row[0].startsWith('kit-')) {
          const [id, url, , integrity] = row
          rows.set(id, { id, url, integrity })
        }
      }
      write(
        seed,
        'config/kit/lock-policy.json',
        `${JSON.stringify({
          trustedDependencies: [],
          scopes: {},
          sources: [...rows.values()],
        })}\n`,
      )
    }

    function keepLowHoistedLock(cwd: string) {
      const lock = Bun.JSONC.parse(readFileSync(join(cwd, 'bun.lock'), 'utf8'))
      assert.ok(lock && typeof lock === 'object' && 'packages' in lock && lock.packages)
      const rows = new Map(
        Object.values(lock.packages)
          .filter(Array.isArray)
          .map((row) => [row[0], row]),
      )
      const kept = Object.entries(lock.packages).filter(
        ([key]) => key !== 'kit-pin' && !key.endsWith('/kit-pin'),
      )
      lock.packages = {
        ...Object.fromEntries(kept),
        'kit-pin': rows.get('kit-pin@1.0.0'),
        'a/kit-pin': rows.get('kit-pin@1.0.1'),
        'c/kit-pin': rows.get('kit-pin@1.0.1'),
      }
      write(cwd, 'bun.lock', `${JSON.stringify(lock, null, 2)}\n`)
    }

    function omittedFixture(
      name: string,
      apps = ['demo'],
      withLock = false,
      stableLayout = false,
      options: LockFixtureOptions = {},
    ) {
      fixture(
        name,
        withLock,
        () => {
          writeZones([...apps, 'carried'], apps)
          write(seed, '.gitignore', 'dist/\nnode_modules/\n')
          write(seed, 'apps/carried/move.txt', 'carried source\n')
          write(seed, `${demo}/move.txt`, 'omitted source\n')
          write(seed, 'outside.txt', 'common ancestor\n')
          write(seed, 'apps/carried/package.json', '{"name":"@kit/carried"}\n')
          write(seed, 'packages/core/package.json', '{"name":"@kit/core","version":"1.0.0"}\n')
          if (!withLock)
            write(
              seed,
              'package.json',
              '{"name":"upgrade-fixture","workspaces":["apps/*","packages/*"]}\n',
            )
          for (const [index, app] of apps.entries())
            write(seed, `apps/${app}/package.json`, `{"name":"@kit/fixture-${index}"}\n`)
          writeOmittedManifest('1.0.0', withLock)
          for (const path of [
            zeroScript,
            'scripts/kit/lib/physical-path.ts',
            'scripts/kit/lib/product-dependabot.ts',
          ])
            copyFixture(path)
          if (withLock) plantLockFixture(stableLayout, options)
        },
        options.graphPackages,
      )
    }

    function declareOmissions(apps = ['demo']) {
      pg('rm', '-qr', '--', ...apps.map((name) => `apps/${name}`))
      write(product, omissionFile, `${JSON.stringify({ version: 1, apps })}\n`)
      pg('add', omissionFile)
      pg('commit', '-qm', 'omit Kit Apps')
    }

    function updateOmittedFiles() {
      write(seed, `${demo}/move.txt`, 'updated omitted source\n')
      write(seed, `${demo}/added.txt`, 'upstream addition\n')
      advance()
    }

    suite.test('omitted app changes are pruned and new Kit Apps are carried', () => {
      omittedFixture('omitted-prune')
      declareOmissions()
      write(product, `${demo}/dist/keep`, 'local build output\n')
      writeZones(['demo', 'carried', 'new-app'], ['demo'])
      write(seed, 'apps/new-app/package.json', '{"name":"@kit/new-app"}\n')
      write(seed, `${demo}/dist/other`, 'not the ignored local file\n')
      sg('add', '-f', `${demo}/dist/other`)
      updateOmittedFiles()
      const output = passed(upgrade([], { REAL_ZERO_EDIT: '1' }))
      assert.match(output, /check-zero-edit-zones: (?:OK|PASS)/)
      assert.equal(parents(), 3)
      assert.equal(pg('ls-tree', '-r', 'HEAD', '--', demo), '')
      assert.equal(existsSync(join(product, demo, 'move.txt')), false)
      assert.equal(existsSync(join(product, demo, 'added.txt')), false)
      assert.equal(existsSync(join(product, demo, 'dist/other')), false)
      assert.equal(readFileSync(join(product, demo, 'dist/keep'), 'utf8'), 'local build output\n')
      assert.ok(pg('show', 'HEAD:apps/new-app/package.json'))
    })

    suite.test('no MERGE_HEAD means no pruning or install even when merge reports success', () => {
      omittedFixture('unopened-omission')
      declareOmissions()
      updateOmittedFiles()
      const before = head()
      refused(
        upgrade([], wrappedGit("if (args.includes('merge')) process.exit(0)")),
        /did not open a merge/,
      )
      assert.equal(head(), before)
      assert.equal(mergeHead(), false)
      assert.equal(status(), '')
      assert.equal(existsSync(join(dir, 'bun.log')), false)
    })

    suite.test('ignored file collision stops with identical bytes and no merge', () => {
      omittedFixture('ignored-collision')
      declareOmissions()
      const path = `${demo}/dist/ignored`
      const before = head()
      write(product, path, 'local ignored bytes\n')
      write(seed, path, 'upstream bytes\n')
      sg('add', '-f', path)
      advance()
      refused(upgrade(), /ignored|would be overwritten/i)
      assert.equal(readFileSync(join(product, path), 'utf8'), 'local ignored bytes\n')
      assert.equal(head(), before)
      assert.equal(mergeHead(), false)
      assert.equal(status(), '')
    })

    for (const [label, app, from, to, editSource] of [
      ['upstream rename into', 'demo', 'apps/carried/move.txt', `${demo}/in.txt`, false],
      ['upstream rename out of', 'demo', `${demo}/move.txt`, 'apps/carried/out.txt', false],
      [
        'upstream rename of Product-edited source into',
        'demo',
        'apps/carried/move.txt',
        `${demo}/in.txt`,
        true,
      ],
      ['upstream rename into accented', 'démo', 'apps/carried/move.txt', 'apps/démo/in.txt', true],
    ] as const) {
      suite.test(`${label} an omitted prefix stops before merge`, () => {
        omittedFixture(`rename-${app}-${editSource}-${to.replaceAll('/', '-')}`, [app])
        declareOmissions([app])
        if (editSource) {
          write(product, from, 'Product edit\n')
          pg('commit', '-qam', 'edit carried source')
        }
        sg('mv', from, to)
        advance()
        const before = head()
        refused(upgrade(), /rename crosses an omitted Kit App prefix/)
        assert.equal(head(), before)
        assert.equal(mergeHead(), false)
        assert.equal(status(), '')
      })
    }

    suite.test(
      'scaffold copy stays Product-owned across upgrades after omitting its starter',
      () => {
        const starter = 'apps/starter-api'
        const scaffold = 'apps/acme-api'
        omittedFixture('scaffold-copy', ['starter-api'])
        write(seed, `${starter}/src/index.ts`, 'export const original = 1\n')
        advance()
        fetch()
        passed(upgrade())
        write(product, `${scaffold}/src/index.ts`, 'export const original = 1\n')
        pg('add', scaffold)
        pg('commit', '-qm', 'scaffold Product from starter')
        declareOmissions(['starter-api'])
        write(seed, 'unrelated', 'an unrelated Kit change\n')
        advance()
        fetch()
        assert.match(passed(upgrade(['--check'])), /upgrade pending/)
        passed(upgrade())
        write(seed, `${starter}/src/index.ts`, 'export const upstreamEdit = 2\n')
        advance()
        assert.match(
          passed(upgrade([], { REAL_ZERO_EDIT: '1' })),
          /check-zero-edit-zones: (?:OK|PASS)/,
        )
        assert.equal(pg('show', `HEAD:${scaffold}/src/index.ts`), 'export const original = 1')
        assert.equal(pg('ls-tree', '-r', 'HEAD', '--', starter), '')
      },
    )

    suite.test('literal pathspec environment cannot bypass pruning', () => {
      omittedFixture('literal-env-prune')
      declareOmissions()
      updateOmittedFiles()
      passed(upgrade([], { GIT_LITERAL_PATHSPECS: '1', REAL_ZERO_EDIT: '1' }))
      assert.equal(pg('ls-tree', '-r', 'HEAD', '--', demo), '')
    })
    suite.test('an older Git only blocks when ignored paths require a merge preview', () => {
      omittedFixture('old-preview')
      declareOmissions()
      updateOmittedFiles()
      const extra = wrappedGit("if (args.includes('merge-tree')) process.exit(129)")
      write(product, `${demo}/dist/keep`, 'local build output\n')
      refused(upgrade([], extra), /Git 2\.38 or later.*ignored/)
      assert.equal(mergeHead(), false)
      rmSync(join(product, `${demo}/dist/keep`))
      passed(upgrade([], extra))
      assert.equal(parents(), 3)
    })
    for (const target of ['inherited-zones', 'omission-listing'] as const) {
      suite.test(`SIGINT during ${target} exits as an interruption`, () => {
        omittedFixture(`signal-${target}`)
        declareOmissions()
        updateOmittedFiles()
        const base = JSON.parse(readFileSync(join(product, inherit), 'utf8')).upstreamCommit
        const extra = wrappedGit(`
if (${target === 'inherited-zones' ? `args[0] === 'show' && args[1] === ${JSON.stringify(`${base}:${zonesFile}`)}` : "args.includes('ls-files') && args.some((arg) => arg.startsWith(':(literal)apps/'))"}) {
  process.kill(process.ppid, 'SIGINT')
  process.kill(process.pid, 'SIGINT')
}`)
        const output = refused(upgrade([], extra), undefined, 130)
        assert.doesNotMatch(output, /git (?:show|ls-files) failed/)
        assert.equal(mergeHead(), false)
        assert.equal(status(), '')
      })
    }
    suite.test('other conflicts stay manual after omitted paths are pruned', () => {
      omittedFixture('outside-conflict')
      declareOmissions()
      write(product, 'outside.txt', 'Product edit\n')
      pg('commit', '-qam', 'Product outside edit')
      write(seed, 'outside.txt', 'Kit edit\n')
      updateOmittedFiles()
      const before = head()
      refused(upgrade(), /resolve the merge conflict/)
      assert.equal(mergeHead(), true)
      assert.equal(head(), before)
      assert.equal(pg('diff', '--name-only', '--diff-filter=U'), 'outside.txt')
      assert.equal(pg('ls-files', '--', demo), '')
      assert.equal(existsSync(join(product, demo)), false)
    })

    suite.test('a recorded rerere resolution must not stage an outside conflict', () => {
      omittedFixture('outside-rerere')
      declareOmissions()
      write(product, 'outside.txt', 'Product edit\n')
      pg('commit', '-qam', 'Product outside edit')
      write(seed, 'outside.txt', 'Kit edit\n')
      updateOmittedFiles()
      fetch()
      pg('config', 'rerere.enabled', 'true')
      pg('config', 'rerere.autoUpdate', 'true')
      refused(git(product, ['merge', '--no-commit', '--no-ff', upstream]))
      write(product, 'outside.txt', 'Recorded resolution\n')
      pg('rerere')
      pg('merge', '--abort')
      refused(upgrade(), /resolve the merge conflict/)
      assert.equal(pg('diff', '--name-only', '--diff-filter=U'), 'outside.txt')
      assert.equal(pg('ls-files', '--', demo), '')
    })

    suite.test('a retired entry is staged and reported before a manual conflict stop', () => {
      omittedFixture('retire-with-conflict')
      declareOmissions()
      write(product, 'outside.txt', 'Product edit\n')
      pg('commit', '-qam', 'Product outside edit')
      sg('rm', '-qr', '--', demo)
      writeZones(['carried'], [])
      write(seed, 'outside.txt', 'Kit edit\n')
      advance()
      const result = upgrade()
      refused(result, /resolve the merge conflict/)
      assert.match(result.stdout, /retired Kit App.*demo/)
      assert.equal(pg('diff', '--cached', '--diff-filter=D', '--name-only'), omissionFile)
      assert.equal(pg('diff', '--name-only', '--diff-filter=U'), 'outside.txt')
    })

    for (const remaining of [false, true]) {
      suite.test(
        `retirement ${remaining ? 'keeps remaining omissions' : 'deletes the empty declaration'}`,
        () => {
          const apps = remaining ? ['demo', 'second'] : ['demo']
          const retained = apps.slice(1)
          omittedFixture(`retire-${remaining}`, apps)
          declareOmissions(apps)
          sg('rm', '-qr', '--', demo)
          writeZones([...retained, 'carried'], retained)
          advance()
          assert.match(passed(upgrade([], { REAL_ZERO_EDIT: '1' })), /retired Kit App.*demo/)
          assert.equal(parents(), 3)
          assert.equal(
            JSON.parse(pg('show', `HEAD:${inherit}`)).upstreamCommit,
            sg('rev-parse', 'HEAD'),
          )
          if (remaining) {
            assert.deepEqual(JSON.parse(pg('show', `HEAD:${omissionFile}`)), {
              version: 1,
              apps: retained,
            })
          } else {
            assert.equal(pg('ls-tree', '-r', 'HEAD', '--', omissionFile), '')
            assert.equal(existsSync(join(product, omissionFile)), false)
          }
        },
      )
    }

    suite.test('a Kit App no longer omittable must be restored in a Product commit first', () => {
      omittedFixture('no-longer-omittable')
      declareOmissions()
      writeZones(['demo', 'carried'], [])
      advance()
      const before = head()
      refused(upgrade(), /demo.*no longer omittable.*restore.*inherited commit.*own commit/s)
      assert.equal(mergeHead(), false)
      assert.equal(head(), before)
      assert.equal(status(), '')
    })

    suite.test('--check reports upstream omitted paths as pruned on merge without writing', () => {
      omittedFixture('check-omission')
      declareOmissions()
      updateOmittedFiles()
      fetch()
      const before = snapshot()
      const output = passed(upgrade(['--check']))
      assert.match(output, /pruned on merge: .*apps\/demo\/added\.txt/)
      assert.match(output, /pruned on merge: .*apps\/demo\/move\.txt/)
      assert.doesNotMatch(output, /pruned on merge: .*change/)
      assert.deepEqual(snapshot(), before)
    })

    function omittedLockFixture(name: string, pruned: boolean) {
      omittedFixture(name, ['demo'], true)
      declareOmissions()
      if (pruned) {
        generateLock(product)
        pg('commit', '-qam', 'prune absent workspace lock rows')
        assert.doesNotMatch(pg('show', 'HEAD:bun.lock'), /@kit\/demo|kit-pin@1\.0\.0/)
      }
      writeOmittedManifest('2.0.0', true)
      generateLock(seed)
      advance()
      assert.match(sg('show', 'HEAD:bun.lock'), /"version": "2\.0\.0"/)
      assert.match(sg('show', 'HEAD:bun.lock'), /kit-pin@1\.0\.0/)
    }

    for (const pruned of [false, true]) {
      suite.test(
        `lock rows ${pruned ? 'already pruned (text conflict)' : 'kept'} upgrade through real lock checks`,
        () => {
          omittedLockFixture(`lock-omitted-${pruned}`, pruned)
          const output = passed(upgrade([], { REAL_LOCK: '1', REAL_ZERO_EDIT: '1' }))
          assert.match(output, /lock-provenance: passed/)
          assert.match(output, /check-zero-edit-zones: (?:OK|PASS)/)
          assert.equal(parents(), 3)
          const lock = pg('show', 'HEAD:bun.lock')
          if (pruned) {
            assert.match(output, /resolved bun\.lock conflict/)
            assert.doesNotMatch(lock, /"apps\/demo"|@kit\/demo|kit-pin@1\.0\.0/)
          } else {
            assert.match(lock, /"version": "2\.0\.0"/)
            assert.match(lock, /kit-pin@1\.0\.0/)
          }
          assert.equal(status(), '')
        },
      )
    }

    const patchIdent = 'kit-pin@1.0.0'
    const basePatch = 'patches/kit-pin@1.0.0.patch'
    const tipPatch = 'patches/kit-pin-1.0.0.patch'

    function setPatchPath(path: string) {
      const manifest = JSON.parse(readFileSync(join(seed, 'package.json'), 'utf8'))
      manifest.patchedDependencies = { [patchIdent]: path }
      write(seed, 'package.json', `${JSON.stringify(manifest)}\n`)
    }

    function plantOmittedPatch() {
      write(
        seed,
        basePatch,
        "diff --git a/index.js b/index.js\nnew file mode 100644\n--- /dev/null\n+++ b/index.js\n@@ -0,0 +1 @@\n+module.exports = 'patched'\n",
      )
      setPatchPath(basePatch)
    }

    function addProductPatchConsumer() {
      const manifest = 'apps/product-tool/package.json'
      write(product, manifest, '{"name":"product-tool","dependencies":{"kit-pin":"1.0.0"}}\n')
      pg('add', manifest)
    }

    function patchLockFixture(name: string, apps = ['demo']) {
      omittedFixture(name, apps, true, false, { manifests: plantOmittedPatch })
    }

    function checkOmittedPatchMove(productConsumesPatch: boolean) {
      patchLockFixture(`lock-omitted-patch-${productConsumesPatch}`)
      assert.match(
        sg('show', 'HEAD:bun.lock'),
        /"kit-pin@1\.0\.0": "patches\/kit-pin@1\.0\.0\.patch"/,
      )
      declareOmissions()
      if (productConsumesPatch) addProductPatchConsumer()
      generateLock(product)
      pg('commit', '-qam', 'prune absent workspace lock rows')
      const ours = pg('show', 'HEAD:bun.lock')
      assert.doesNotMatch(ours, /"apps\/demo"|@kit\/demo|kit-alias/)
      if (productConsumesPatch) {
        assert.match(ours, /"apps\/product-tool": \{[^}]*"kit-pin": "1\.0\.0"/)
        assert.match(ours, /"(?:product-tool\/)?kit-pin": \["kit-pin@1\.0\.0"/)
        assert.match(ours, /"kit-pin@1\.0\.0": "patches\/kit-pin@1\.0\.0\.patch"/)
      } else {
        assert.doesNotMatch(ours, /kit-pin@1\.0\.0/)
      }

      sg('mv', basePatch, tipPatch)
      setPatchPath(tipPatch)
      writeOmittedManifest('2.0.0', true)
      generateLock(seed)
      advance()
      assert.match(
        sg('show', 'HEAD:bun.lock'),
        /"kit-pin@1\.0\.0": "patches\/kit-pin-1\.0\.0\.patch"/,
      )

      const output = passed(upgrade([], { REAL_LOCK: '1', REAL_ZERO_EDIT: '1' }))
      assert.match(output, /resolved bun\.lock conflict/)
      assert.match(output, /lock-provenance: passed/)
      const expected = Bun.JSONC.parse(ours)
      assert.ok(expected && typeof expected === 'object')
      assert.deepEqual(Bun.JSONC.parse(pg('show', 'HEAD:bun.lock')), {
        ...expected,
        ...(productConsumesPatch ? { patchedDependencies: { [patchIdent]: tipPatch } } : {}),
      })
      assert.equal(parents(), 3)
      assert.equal(status(), '')
    }

    suite.test('an omitted patch move prunes the omitted-only patch', () =>
      checkOmittedPatchMove(false),
    )
    suite.test('an omitted patch move keeps the Product App patch at its tip path', () =>
      checkOmittedPatchMove(true),
    )

    suite.test('a Kit lock dropping a patch projection keeps it for a Product App', () => {
      patchLockFixture('patch-projected-for-product')
      declareOmissions()
      addProductPatchConsumer()
      generateLock(product)
      pg('commit', '-qam', 'prune omitted App and install the patched version from Product')
      const ours = pg('show', 'HEAD:bun.lock')
      assert.match(ours, /"kit-pin@1\.0\.0": "patches\/kit-pin@1\.0\.0\.patch"/)

      sg('mv', basePatch, tipPatch)
      setPatchPath(tipPatch)
      writeOmittedManifest('2.0.0')
      generateLock(seed)
      advance()
      assert.doesNotMatch(sg('show', 'HEAD:bun.lock'), /kit-pin@1\.0\.0|patchedDependencies/)
      assert.deepEqual(JSON.parse(sg('show', 'HEAD:package.json')).patchedDependencies, {
        [patchIdent]: tipPatch,
      })

      const output = passed(upgrade([], { REAL_LOCK: '1', REAL_ZERO_EDIT: '1' }))
      assert.match(output, /resolved bun\.lock conflict/)
      assert.match(output, /lock-provenance: passed/)
      const expected = Bun.JSONC.parse(ours)
      assert.ok(expected && typeof expected === 'object')
      assert.deepEqual(Bun.JSONC.parse(pg('show', 'HEAD:bun.lock')), {
        ...expected,
        patchedDependencies: { [patchIdent]: tipPatch },
      })
      assert.equal(parents(), 3)
      assert.equal(status(), '')
    })

    suite.test('an inherited lock patch disappears when its last omitted App is pruned', () => {
      const other = 'demo-other'
      patchLockFixture('patch-projected-away-from-product', ['demo', other])
      declareOmissions([other])
      generateLock(product)
      pg('commit', '-qam', 'prune the other omitted App')
      pg('rm', '-qr', '--', demo)
      write(product, omissionFile, `{"version":1,"apps":["demo","${other}"]}\n`)
      pg('commit', '-qam', 'omit demo without pruning its lock rows yet')
      const ours = pg('show', 'HEAD:bun.lock')
      assert.doesNotMatch(ours, /apps\/demo-other/)
      assert.match(ours, /"apps\/demo"|@kit\/demo/)
      assert.match(ours, /"kit-pin": \["kit-pin@1\.0\.0"/)
      assert.match(ours, /"kit-pin@1\.0\.0": "patches\/kit-pin@1\.0\.0\.patch"/)

      sg('mv', basePatch, tipPatch)
      setPatchPath(tipPatch)
      writeOmittedManifest('2.0.0', true)
      write(seed, `apps/${other}/package.json`, '{"name":"@kit/fixture-1","version":"2.0.0"}\n')
      generateLock(seed)
      advance()
      assert.match(
        sg('show', 'HEAD:bun.lock'),
        /"kit-pin@1\.0\.0": "patches\/kit-pin-1\.0\.0\.patch"/,
      )

      const output = passed(upgrade([], { REAL_LOCK: '1', REAL_ZERO_EDIT: '1' }))
      assert.match(output, /resolved bun\.lock conflict/)
      assert.match(output, /lock-provenance: passed/)
      const lock = pg('show', 'HEAD:bun.lock')
      assert.doesNotMatch(lock, /"apps\/demo"|@kit\/demo|kit-pin@1\.0\.0|patchedDependencies/)
      assert.deepEqual(JSON.parse(pg('show', 'HEAD:package.json')).patchedDependencies, {
        [patchIdent]: tipPatch,
      })
      assert.equal(parents(), 3)
      assert.equal(status(), '')
    })

    suite.test(
      'an omitted lock conflict preserves Product dependencies and the Kit retained bump',
      () => {
        omittedLockFixture('lock-omitted-independent-rows', true)
        const tool = 'apps/product-tool/package.json'
        const utility = 'apps/product-utility/package.json'
        write(
          product,
          tool,
          '{"name":"product-tool","dependencies":{"@product/utility":"workspace:*","kit-pin":"1.0.1"}}\n',
        )
        write(product, utility, '{"name":"@product/utility","version":"1.0.0"}\n')
        generateLock(product)
        pg('add', tool, utility, 'bun.lock')
        pg('commit', '-qm', 'add Product App and its dependency')
        const ours = pg('show', 'HEAD:bun.lock')
        assert.match(ours, /@product\/utility@workspace:apps\/product-utility/)
        assert.doesNotMatch(ours, /@kit\/demo|kit-pin@1\.0\.0|kit-alias/)
        assert.match(sg('show', 'HEAD:bun.lock'), /"kit-alias": \["kit-pin@1\.0\.0"/)
        writeOmittedManifest('2.0.0', true, '1.0.1')
        write(seed, 'apps/carried/package.json', '{"name":"@kit/carried","version":"3.0.0"}\n')
        generateLock(seed)
        assert.match(
          readFileSync(join(seed, 'bun.lock'), 'utf8'),
          /"kit-alias": \["kit-pin@1\.0\.1"/,
        )
        sg('commit', '-qam', 'bump retained Kit App and omitted package alias')
        push()

        const output = passed(upgrade([], { REAL_LOCK: '1', REAL_ZERO_EDIT: '1' }))
        assert.match(output, /resolved bun\.lock conflict/)
        assert.match(output, /lock-provenance: passed/)
        assert.match(output, /check-zero-edit-zones: (?:OK|PASS)/)
        const lock = pg('show', 'HEAD:bun.lock')
        assert.match(lock, /"apps\/product-tool": \{[^}]*"@product\/utility": "workspace:\*"/)
        assert.match(lock, /@product\/utility@workspace:apps\/product-utility/)
        assert.match(lock, /"apps\/carried": \{[^}]*"version": "3\.0\.0"/)
        assert.doesNotMatch(lock, /"apps\/demo"|@kit\/demo|kit-pin@1\.0\.0|kit-alias/)
        assert.equal(parents(), 3)
        assert.equal(status(), '')
      },
    )

    suite.test('adjacent retained lock insertions stay manual with omitted rows kept', () => {
      omittedFixture('lock-omissions-unrelated-conflict', ['demo'], true)
      declareOmissions()
      const omittedManifest = pg('show', `HEAD^:${demo}/package.json`)
      write(product, `${demo}/package.json`, `${omittedManifest}\n`)
      for (const [cwd, name, commit] of [
        [product, 'b-product', pg],
        [seed, 'b-kit', sg],
      ] as const) {
        write(cwd, `apps/${name}/package.json`, `{"name":"${name}"}\n`)
        generateLock(cwd)
        if (cwd === product) rmSync(join(product, `${demo}/package.json`))
        commit('add', `apps/${name}`, 'bun.lock')
        commit('commit', '-qm', `add ${name}`)
        if (cwd === product) assert.match(pg('show', 'HEAD:bun.lock'), /@kit\/demo/)
      }
      push()
      const before = head()
      refused(upgrade([], { REAL_LOCK: '1' }), /lock conflict.*not caused by the omission/)
      assert.equal(head(), before)
      assert.equal(pg('diff', '--name-only', '--diff-filter=U'), 'bun.lock')
    })

    suite.test(
      'a key owned by a retained App at the base cannot authorize lock auto-resolution',
      () => {
        const retained = 'apps/b/package.json'
        const withoutLater = '{"name":"b"}\n'
        omittedFixture('lock-omissions-base-ownership', ['demo'], true, false, {
          manifests() {
            write(seed, retained, '{"name":"b","dependencies":{"kit-later":"npm:kit-pin@1.0.0"}}\n')
          },
        })
        assert.match(pg('show', 'HEAD:bun.lock'), /"kit-later": \["kit-pin@1\.0\.0"/)
        const omittedManifest = pg('show', `HEAD:${demo}/package.json`)
        declareOmissions()
        write(product, retained, withoutLater)
        write(product, `${demo}/package.json`, `${omittedManifest}\n`)
        generateLock(product)
        rmSync(join(product, `${demo}/package.json`))
        pg('commit', '-qam', 'remove the retained dependency but keep the omitted rows')
        const ours = pg('show', 'HEAD:bun.lock')
        assert.match(ours, /"apps\/demo":/)
        assert.doesNotMatch(ours, /kit-later/)

        write(seed, retained, withoutLater)
        writeOmittedManifest('2.0.0', true, '1.0.1', 'kit-later')
        generateLock(seed)
        advance()
        assert.match(sg('show', 'HEAD:bun.lock'), /"kit-later": \["kit-pin@1\.0\.1"/)
        const before = head()
        refused(
          upgrade([], { REAL_LOCK: '1', REAL_ZERO_EDIT: '1' }),
          /lock conflict.*not caused by the omission/,
        )
        assert.equal(head(), before)
        assert.equal(pg('status', '--porcelain', '--', 'bun.lock'), 'UU bun.lock')
      },
    )

    type SharedKeyChange = 'add' | 'update' | 'delete'
    type SharedKeyUse = 'unused' | 'required' | 'optional alias'
    const frozenOffline = ['--no-env-file', 'install', '--offline', '--frozen-lockfile']
    const aliasRow = (key: string, version: string) =>
      new RegExp(`"${key}":\\s*\\[\\s*"kit-pin@${version.replaceAll('.', '\\.')}"`)

    function productAliasVersion(checkout: string, key: string) {
      return passed(
        run('bun', ['-e', `console.log(require("${key}/package.json").version)`], {
          cwd: join(checkout, 'apps/product-tool'),
          env,
        }),
      )
    }

    function installProductAlias(key: string, section: string) {
      const workspace = 'apps/product-tool'
      const manifest = `${workspace}/package.json`
      const exact = 'npm:kit-pin@1.0.0'
      const range = 'npm:kit-pin@^1.0.0'
      const toolManifest = `{"name":"product-tool","${section}":{"${key}":"${exact}"}}\n`
      write(product, manifest, toolManifest)
      generateLock(product)
      // Start with a valid low resolution for the range, without depending on registry ordering.
      write(product, manifest, toolManifest.replace(exact, range))
      const pinned = readFileSync(join(product, 'bun.lock'), 'utf8')
      const start = pinned.indexOf(`"${workspace}": {`)
      assert.ok(start >= 0)
      const lockedTool = pinned.slice(start).replace(`"${key}": "${exact}"`, `"${key}": "${range}"`)
      write(product, 'bun.lock', pinned.slice(0, start) + lockedTool)
      passed(run('bun', frozenOffline, { cwd: product, env }))
      pg('add', workspace)
      assert.equal(productAliasVersion(product, key), '1.0.0')
    }

    function sharedKeyFixture(
      change: SharedKeyChange,
      use: SharedKeyUse,
      carried?: 'base' | 'tip',
    ) {
      const key = use === 'optional alias' ? 'kit-alias' : 'kit-shared'
      const next = 'kit-next'
      const carriedManifest = 'apps/carried/package.json'
      const carriedWith = (version: string) =>
        `{"name":"@kit/carried","dependencies":{"${key}":"npm:kit-pin@${version}"}}\n`
      omittedFixture(`lock-shared-${change}-${use}-${carried}`, ['demo'], true, false, {
        manifests() {
          writeOmittedManifest('1.0.0', true, '1.0.0', change === 'add' ? next : key)
          if (carried === 'base') write(seed, carriedManifest, carriedWith('1.0.0'))
        },
      })
      const base = pg('show', 'HEAD:bun.lock')
      if (change === 'add') assert.doesNotMatch(base, new RegExp(`"${key}":`))
      else assert.match(base, aliasRow(key, '1.0.0'))
      declareOmissions()
      if (use === 'unused') generateLock(product)
      else installProductAlias(key, use === 'required' ? 'dependencies' : 'optionalDependencies')
      pg('add', 'bun.lock')
      pg('commit', '-qm', 'prune demo and lock Product dependencies')
      assert.doesNotMatch(pg('show', 'HEAD:bun.lock'), /"apps\/demo":/)

      writeOmittedManifest('2.0.0', true, '1.0.1', change === 'delete' ? next : key)
      if (carried === 'base') write(seed, carriedManifest, '{"name":"@kit/carried"}\n')
      if (carried === 'tip') write(seed, carriedManifest, carriedWith('1.0.1'))
      generateLock(seed)
      advance()
      const tip = sg('show', 'HEAD:bun.lock')
      if (change === 'delete') {
        assert.doesNotMatch(tip, new RegExp(`"${key}":`))
        assert.match(tip, aliasRow(next, '1.0.1'))
      } else assert.match(tip, aliasRow(key, '1.0.1'))
      return { key, next }
    }

    function testPackageChangeAttribution() {
      for (const change of ['add', 'update', 'delete'] as const) {
        for (const use of ['unused', 'required', 'optional alias'] as const) {
          suite.test(`omitted-only package ${change} with Product use: ${use}`, () => {
            const { key, next } = sharedKeyFixture(change, use)
            assert.match(
              passed(upgrade([], { REAL_LOCK: '1', REAL_ZERO_EDIT: '1' })),
              /resolved bun\.lock conflict/,
            )
            const lock = pg('show', 'HEAD:bun.lock')
            assert.doesNotMatch(lock, new RegExp(`"${next}":`))
            if (use === 'unused') {
              assert.doesNotMatch(lock, new RegExp(`"${key}":`))
            } else {
              const fresh = join(dir, 'fresh')
              passed(git(dir, ['clone', '-q', product, fresh]))
              passed(run('bun', frozenOffline, { cwd: fresh, env }))
              assert.equal(productAliasVersion(fresh, key), '1.0.0')
              assert.match(lock, aliasRow(key, '1.0.0'))
            }
          })
        }
      }
    }

    testPackageChangeAttribution()

    suite.test('a package update reached by a retained Kit App still applies', () => {
      const { key } = sharedKeyFixture('update', 'required', 'tip')
      assert.match(
        passed(upgrade([], { REAL_LOCK: '1', REAL_ZERO_EDIT: '1' })),
        /resolved bun\.lock conflict/,
      )
      assert.match(pg('show', 'HEAD:bun.lock'), aliasRow(key, '1.0.1'))
      assert.equal(productAliasVersion(product, key), '1.0.1')
    })

    suite.test(
      'the rewrite guard rejects a lost optional resolution in an unchanged Product workspace',
      () => {
        sharedKeyFixture('delete', 'optional alias', 'base')
        const before = head()
        refused(
          upgrade([], { REAL_LOCK: '1', REAL_ZERO_EDIT: '1' }),
          /apps\/product-tool: kit-alias no longer resolves/,
        )
        assert.equal(head(), before)
        assert.equal(pg('status', '--porcelain', '--', 'bun.lock'), 'UU bun.lock')
      },
    )

    const coreManifest = 'packages/core/package.json'
    const productTool = 'apps/product-tool/package.json'
    const leafRange = 'npm:kit-pin@^1.0.0'
    const leafExact = 'npm:kit-pin@1.0.0'
    const coreLeaf = '@kit/core/leaf-alias'
    const loadLock = (cwd: string) => Bun.JSONC.parse(readFileSync(join(cwd, 'bun.lock'), 'utf8'))

    function editLock(
      cwd: string,
      change: (rows: Record<string, unknown>, workspaces: Record<string, unknown>) => void,
    ) {
      const lock: unknown = loadLock(cwd)
      assert.ok(lock && typeof lock === 'object' && 'packages' in lock && 'workspaces' in lock)
      assert.ok(lock.packages && typeof lock.packages === 'object')
      assert.ok(lock.workspaces && typeof lock.workspaces === 'object')
      const packages = { ...lock.packages }
      const workspaces = { ...lock.workspaces }
      change(packages, workspaces)
      write(cwd, 'bun.lock', `${JSON.stringify({ ...lock, packages, workspaces }, null, 2)}\n`)
    }

    function writeCoreLeaf(
      cwd: string,
      version: string,
      mode: 'peer' | 'required',
      spec = leafRange,
    ) {
      const dependency = { 'leaf-alias': spec }
      const deps =
        mode === 'peer'
          ? {
              peerDependencies: dependency,
              peerDependenciesMeta: { 'leaf-alias': { optional: true } },
            }
          : { dependencies: dependency }
      write(cwd, coreManifest, `${JSON.stringify({ name: '@kit/core', version, ...deps })}\n`)
    }

    function writePeerTool(direct: boolean) {
      const dependencies = {
        '@kit/core': 'workspace:*',
        ...(direct ? { 'leaf-alias': 'npm:kit-leaf@1.0.0' } : {}),
      }
      write(product, productTool, `${JSON.stringify({ name: 'product-tool', dependencies })}\n`)
    }

    function freshInstall() {
      const fresh = join(dir, 'fresh')
      passed(git(dir, ['clone', '-q', product, fresh]))
      passed(run('bun', frozenOffline, { cwd: fresh, env }))
      return fresh
    }

    function optionalPeerFixture(name: string, direct: boolean, version: string) {
      omittedFixture(name, ['demo'], true, false, {
        graphPackages: true,
        manifests() {
          write(
            seed,
            `${demo}/package.json`,
            '{"name":"@kit/demo","version":"1.0.0","dependencies":{"leaf-alias":"npm:kit-leaf@1.0.0"}}\n',
          )
          writeCoreLeaf(seed, '1.0.0', 'peer', 'npm:kit-leaf@^1.0.0')
        },
      })
      const inherited: unknown = loadLock(seed)
      assert.ok(inherited && typeof inherited === 'object' && 'packages' in inherited)
      const rows = inherited.packages
      assert.ok(rows && typeof rows === 'object' && 'leaf-alias' in rows)
      const leaf = rows['leaf-alias']
      declareOmissions()
      writePeerTool(direct)
      generateLock(product)
      editLock(product, (packages) => {
        packages['leaf-alias'] = leaf
      })
      passed(run('bun', frozenOffline, { cwd: product, env }))
      pg('add', productTool, 'bun.lock')
      pg('commit', '-qm', 'prune demo and keep its formerly served optional peer')
      assert.match(pg('show', 'HEAD:bun.lock'), /"leaf-alias":\s*\[\s*"kit-leaf@1\.0\.0"/)

      write(seed, `${demo}/package.json`, '{"name":"@kit/demo","version":"2.0.0"}\n')
      writeCoreLeaf(seed, version, 'peer', 'npm:kit-leaf@^1.0.0')
      rmSync(join(seed, 'bun.lock'))
      generateLock(seed)
      advance()
      assert.doesNotMatch(sg('show', 'HEAD:bun.lock'), /"leaf-alias":\s*\[/)
    }

    function assertCanonicalUnservedPeer(version: string) {
      optionalPeerFixture(`lock-peer-unserved-${version}`, false, version)
      assert.match(
        passed(upgrade([], { REAL_LOCK: '1', REAL_ZERO_EDIT: '1' })),
        /resolved bun\.lock conflict/,
      )
      const fresh = freshInstall()
      const committed = loadLock(fresh)
      rmSync(join(fresh, 'bun.lock'))
      rmSync(join(fresh, 'node_modules'), { recursive: true, force: true })
      generateLock(fresh)
      assert.deepEqual(committed, loadLock(fresh))
      assert.doesNotMatch(pg('show', 'HEAD:bun.lock'), /"leaf-alias":\s*\[/)
    }

    suite.test(
      'an optional peer without a provider is dropped, with or without a workspace version bump',
      () => {
        assertCanonicalUnservedPeer('1.0.1')
        assertCanonicalUnservedPeer('1.0.0')
      },
    )

    suite.test('a Product dependency serves the optional peer and keeps its locked version', () => {
      optionalPeerFixture('lock-peer-product-served', true, '1.0.1')
      assert.match(
        passed(upgrade([], { REAL_LOCK: '1', REAL_ZERO_EDIT: '1' })),
        /resolved bun\.lock conflict/,
      )
      assert.match(pg('show', 'HEAD:bun.lock'), /"leaf-alias":\s*\[\s*"kit-leaf@1\.0\.0"/)
      assert.equal(productAliasVersion(freshInstall(), 'leaf-alias'), '1.0.0')
    })

    function shapeCoreLock(cwd: string, nested: boolean, workspace = 'packages/core') {
      editLock(cwd, (packages, workspaces) => {
        const rows = Object.values(packages)
        const low = rows.find((row) => Array.isArray(row) && row[0] === 'kit-pin@1.0.0')
        const high = rows.find((row) => Array.isArray(row) && row[0] === 'kit-pin@1.0.1')
        assert.ok(high)
        for (const key of Object.keys(packages)) {
          if (key === 'leaf-alias' || key.endsWith('/leaf-alias')) delete packages[key]
        }
        packages['leaf-alias'] = high
        if (nested) {
          assert.ok(low)
          packages[coreLeaf] = low
        }
        const core = workspaces[workspace]
        assert.ok(core && typeof core === 'object')
        workspaces[workspace] = { ...core, dependencies: { 'leaf-alias': leafRange } }
      })
    }

    function nestedCoreFixture(name: string) {
      omittedFixture(name, ['demo'], true, false, {
        manifests() {
          writeCoreLeaf(seed, '1.0.0', 'required', leafExact)
          write(
            seed,
            'apps/carried/package.json',
            '{"name":"@kit/carried","dependencies":{"leaf-alias":"npm:kit-pin@1.0.1"}}\n',
          )
        },
        lock() {
          writeCoreLeaf(seed, '1.0.0', 'required')
          shapeCoreLock(seed, true)
        },
      })
      declareOmissions()
      writePeerTool(false)
      // Start from the inherited nested resolution while regenerating the omitted workspace rows.
      passed(
        run('bun', ['--no-env-file', 'install', '--offline', '--ignore-scripts'], {
          cwd: product,
          env,
        }),
      )
      shapeCoreLock(product, true)
      passed(run('bun', frozenOffline, { cwd: product, env }))
      pg('add', productTool, 'bun.lock')
      pg('commit', '-qm', 'prune demo while retaining the nested Core resolution')
    }

    suite.test('a workspace version bump cannot hide drift of a still-declared dependency', () => {
      nestedCoreFixture('lock-core-version-drift')

      writeOmittedManifest('2.0.0', true)
      writeCoreLeaf(seed, '1.0.1', 'required')
      generateLock(seed)
      shapeCoreLock(seed, false)
      advance()
      const before = head()
      refused(
        upgrade([], { REAL_LOCK: '1', REAL_ZERO_EDIT: '1' }),
        /package @kit\/core\/leaf-alias no longer resolves to the same row/,
      )
      assert.equal(head(), before)
      assert.equal(pg('status', '--porcelain', '--', 'bun.lock'), 'UU bun.lock')
    })

    function relocateCore(nested: boolean) {
      const target = 'packages/core-next'
      nestedCoreFixture(nested ? 'lock-core-relocation' : 'lock-core-relocation-drift')
      sg('mv', 'packages/core', target)
      writeOmittedManifest('2.0.0', true)
      generateLock(seed)
      shapeCoreLock(seed, nested, target)
      advance()
    }

    suite.test('an authorized workspace link relocation preserves the Product resolution', () => {
      relocateCore(true)
      assert.match(
        passed(upgrade([], { REAL_LOCK: '1', REAL_ZERO_EDIT: '1' })),
        /resolved bun\.lock conflict/,
      )
      assert.match(pg('show', 'HEAD:bun.lock'), /@kit\/core@workspace:packages\/core-next/)
      assert.equal(productAliasVersion(freshInstall(), '@kit/core'), '1.0.0')
    })

    suite.test('an authorized workspace relocation does not authorize dependency drift', () => {
      relocateCore(false)
      const before = head()
      refused(
        upgrade([], { REAL_LOCK: '1', REAL_ZERO_EDIT: '1' }),
        /package @kit\/core\/leaf-alias no longer resolves to the same row/,
      )
      assert.equal(head(), before)
      assert.equal(pg('status', '--porcelain', '--', 'bun.lock'), 'UU bun.lock')
    })

    suite.test('a retained release can remove a dependency it no longer declares', () => {
      const carried = 'apps/carried/package.json'
      omittedFixture('lock-retained-declares-less', ['demo'], true, false, {
        graphPackages: true,
        manifests() {
          write(seed, carried, '{"name":"@kit/carried","dependencies":{"kit-parent":"1.0.0"}}\n')
          write(
            seed,
            `${demo}/package.json`,
            '{"name":"@kit/demo","version":"1.0.0","dependencies":{"kit-parent-next":"npm:kit-parent@1.0.1"}}\n',
          )
        },
      })
      declareOmissions()
      write(product, productTool, '{"name":"product-tool","dependencies":{"kit-parent":"1.0.0"}}\n')
      generateLock(product)
      write(
        product,
        productTool,
        '{"name":"product-tool","dependencies":{"kit-parent":"^1.0.0"}}\n',
      )
      editLock(product, (_packages, workspaces) => {
        const tool = workspaces['apps/product-tool']
        assert.ok(tool && typeof tool === 'object')
        workspaces['apps/product-tool'] = { ...tool, dependencies: { 'kit-parent': '^1.0.0' } }
      })
      passed(run('bun', frozenOffline, { cwd: product, env }))
      assert.equal(productAliasVersion(product, 'kit-parent'), '1.0.0')
      pg('add', productTool, 'bun.lock')
      pg('commit', '-qm', 'prune demo and keep the original parent resolution')

      write(seed, carried, '{"name":"@kit/carried","dependencies":{"kit-parent":"1.0.1"}}\n')
      write(seed, `${demo}/package.json`, '{"name":"@kit/demo","version":"2.0.0"}\n')
      generateLock(seed)
      advance()
      assert.match(
        passed(upgrade([], { REAL_LOCK: '1', REAL_ZERO_EDIT: '1' })),
        /resolved bun\.lock conflict/,
      )
      assert.equal(productAliasVersion(freshInstall(), 'kit-parent'), '1.0.1')
    })

    suite.test('automatic pruning preserves the original retained hoisting layout', () => {
      omittedFixture('lock-omitted-stable-hoisting', ['demo'], true, true)
      declareOmissions()
      generateLock(product)
      keepLowHoistedLock(product)
      pg('commit', '-qam', 'prune absent workspace lock rows')
      writeOmittedManifest('2.0.0', true, '1.0.1', 'kit-next')
      generateLock(seed)
      keepLowHoistedLock(seed)
      advance()
      const output = passed(upgrade([], { REAL_LOCK: '1', REAL_ZERO_EDIT: '1' }))
      assert.match(output, /resolved bun\.lock conflict/)
      const lock = pg('show', 'HEAD:bun.lock')
      assert.match(lock, /"kit-pin":\s*\[\s*"kit-pin@1\.0\.0"/)
      assert.match(lock, /"a\/kit-pin":\s*\[\s*"kit-pin@1\.0\.1"/)
      assert.match(lock, /"c\/kit-pin":\s*\[\s*"kit-pin@1\.0\.1"/)
      assert.doesNotMatch(lock, /"apps\/demo"|@kit\/demo|kit-alias|kit-next/)
      assert.equal(parents(), 3)
    })

    suite.test('different Product and Kit edits to the same retained lock row stay manual', () => {
      omittedLockFixture('lock-omitted-plus-retained-conflict', true)
      for (const [file, lock, name] of [
        [product, pg('show', 'HEAD:bun.lock'), 'product-fixture'],
        [seed, sg('show', 'HEAD:bun.lock'), 'kit-fixture'],
      ]) {
        const changed = lock.replace('"hoist-root"', JSON.stringify(name))
        assert.notEqual(changed, lock)
        write(file, 'bun.lock', `${changed}\n`)
      }
      pg('commit', '-qam', 'edit retained lock row in Product')
      sg('commit', '-qam', 'edit the same retained lock row in Kit')
      push()
      const before = head()
      refused(
        upgrade([], { REAL_LOCK: '1' }),
        /bun\.lock conflict at workspaces\[""\]; resolve manually/,
      )
      assert.equal(head(), before)
      assert.equal(mergeHead(), true)
      assert.equal(pg('diff', '--name-only', '--diff-filter=U'), 'bun.lock')
      assert.match(readFileSync(join(product, 'bun.lock'), 'utf8'), /<<<<<<< HEAD/)
      assert.equal(pg('ls-files', '--', demo), '')
    })

    suite.test(
      'an offline rewrite that adds retained rows leaves the original lock conflict',
      () => {
        omittedLockFixture('lock-omitted-rewrite-mismatch', true)
        const workspace = 'apps/product-tool/package.json'
        write(
          product,
          workspace,
          '{"name":"product-tool","dependencies":{"@kit/core":"workspace:*"}}\n',
        )
        pg('add', workspace)
        pg('commit', '-qm', 'add Product workspace without updating the lock')
        const before = head()
        refused(
          upgrade([], { REAL_LOCK: '1' }),
          /offline bun\.lock rewrite did not preserve retained rows, resolutions, or settings/,
        )
        assert.equal(head(), before)
        assert.equal(mergeHead(), true)
        assert.equal(pg('diff', '--name-only', '--diff-filter=U'), 'bun.lock')
        const conflict = readFileSync(join(product, 'bun.lock'), 'utf8')
        assert.match(conflict, /<<<<<<< HEAD/)
        assert.doesNotMatch(conflict, /product-tool/)
      },
    )

    suite.test(
      'lock-provenance failure after automatic lock resolution leaves the merge open',
      () => {
        omittedLockFixture('lock-omitted-provenance-fail', true)
        const before = head()
        refused(
          upgrade([], { REAL_LOCK: '1', FAIL_PROVENANCE: '1' }),
          /merge remains open.*lock-provenance/,
        )
        assert.equal(head(), before)
        assert.equal(mergeHead(), true)
        assert.equal(pg('diff', '--name-only', '--diff-filter=U'), '')
        assert.doesNotMatch(pg('show', ':bun.lock'), /@kit\/demo/)
      },
    )

    suite.test('invalid argument reports the supported upgrade command', () => {
      fixture('usage')
      const output = refused(upgrade(['--unknown']), undefined, 2)
      assert.equal(output, 'usage: bun run kit-upgrade [--check]\n')
    })
    suite.test('kit mode refused', () => {
      fixture('kit')
      pg('remote', 'set-url', 'origin', 'kit')
      pg('rm', '-q', inherit)
      pg('commit', '-qm', 'kit')
      refused(upgrade(), /requires a product clone/)
    })
    suite.test('dirty tree refused', () => {
      fixture('dirty')
      appendFileSync(join(product, 'bun.lock'), 'dirty\n')
      refused(upgrade(), /clean the working tree/)
    })
    suite.test('already up to date', () => {
      fixture('current')
      assert.match(passed(upgrade()), /already up to date/)
    })
    suite.test('clean upgrade rewrites marker and commits through the Kit commit-msg hook', () => {
      fixture('clean')
      for (const path of [
        'commitlint.config.ts',
        'scripts/kit/lefthook-commit-msg.ts',
        'scripts/kit/lib/bare-issue-ref.ts',
        'scripts/kit/lib/hook-runtime.ts',
      ]) {
        copyFixture(path, product)
      }
      pg('add', 'commitlint.config.ts', 'scripts/kit')
      pg('commit', '-qm', 'chore(test): add the Kit commitlint config')
      appendFileSync(join(product, '.git/info/exclude'), '/node_modules\n')
      symlinkSync(join(root, 'node_modules'), join(product, 'node_modules'))
      write(
        product,
        '.git/hooks/commit-msg',
        '#!/usr/bin/env bash\nexec bun --no-env-file --config=config/kit/bunfig.gates.toml --no-install scripts/kit/lefthook-commit-msg.ts "$1"\n',
        0o755,
      )
      advance()
      passed(upgrade())
      const tip = sg('rev-parse', 'HEAD')
      assert.equal(parents(), 3)
      assert.equal(pg('log', '-1', '--format=%s'), `chore(kit): merge Kit ${tip.slice(0, 12)}`)
      assert.equal(JSON.parse(pg('show', `HEAD:${inherit}`)).upstreamCommit, tip)
      assert.equal(status(), '')
      assert.equal(
        readFileSync(join(dir, 'bun.log'), 'utf8'),
        'install --frozen-lockfile --minimum-release-age 0\nrun lock-ranges:check\nrun zero-edit\n',
      )
    })
    suite.test('stale Product scan refreshes in a separate commit before final zero-edit', () => {
      fixture('refresh')
      const scan = '.github/dependabot.yml'
      const generator = 'scripts/kit/configure-product-dependabot.ts'
      const checker = 'scripts/kit/check-zero-edit-zones.ts'
      for (const path of [
        scan,
        generator,
        checker,
        'scripts/kit/lib/jsonc-strict.ts',
        'scripts/kit/lib/kit-apps.ts',
        'scripts/kit/lib/checkout-ls-files.ts',
        'scripts/kit/lib/checkout-integrity.ts',
        'scripts/kit/lib/physical-path.ts',
        'scripts/kit/lib/product-dependabot.ts',
        'config/kit/zero-edit-zones.json',
      ]) {
        copyFixture(path)
      }
      for (const app of readKitRoster(seed).apps)
        write(seed, `apps/${app}/package.json`, `${JSON.stringify({ name: `@kit/${app}` })}\n`)
      write(seed, 'package.json', `{"scripts":{"zero-edit":"bun ${flags.join(' ')} ${checker}"}}\n`)
      advance()
      fetch()
      pg('merge', '-q', '--no-edit', 'upstream/main')
      pg('remote', 'set-url', 'origin', 'https://github.com/example/product.git')
      write(product, inherit, `{"version":1,"upstreamCommit":"${sg('rev-parse', 'HEAD')}"}\n`)
      write(product, 'apps/product-api/package.json', '{}\n')
      pg('add', inherit, 'apps')
      pg('commit', '-qm', 'add Product app')
      passed(run('bun', [...flags, generator], { cwd: product, env }))
      pg('add', scan)
      pg('commit', '-qm', 'configure Product scan')
      write(product, 'apps/product-web/package.json', '{}\n')
      pg('add', 'apps')
      pg('commit', '-qm', 'add second Product app')
      write(seed, 'later', 'later\n')
      sg('add', 'later')
      sg('commit', '-qm', 'new Kit tip')
      push()
      assert.match(
        passed(upgrade([], { REAL_ZERO_EDIT: '1' })),
        /check-zero-edit-zones: (?:OK|PASS)/,
      )
      assert.equal(pg('log', '-1', '--format=%s'), 'chore(deps): refresh Product Dependabot scan')
      assert.equal(pg('rev-list', '--parents', '-n', '1', 'HEAD^').split(/\s+/).length, 3)
      assert.match(pg('show', `HEAD:${scan}`), /^ +- "\/apps\/product-web"$/m)
      assert.equal(status(), '')
    })
    suite.test('LICENSE preserved when present and different', () => {
      fixture('license')
      const license = pg('show', 'HEAD:LICENSE')
      write(seed, 'LICENSE', 'changed-upstream-license\n')
      advance()
      passed(upgrade())
      assert.equal(pg('show', 'HEAD:LICENSE'), license)
      assert.equal(status(), '')
    })
    suite.test('LICENSE kept absent', () => {
      fixture('absent')
      sg('rm', '-q', 'LICENSE')
      sg('commit', '-qm', 'remove-license')
      push()
      fetch()
      pg('merge', '-q', '--no-edit', 'upstream/main')
      write(seed, 'LICENSE', 'new-upstream-license\n')
      advance()
      passed(upgrade())
      assert.notEqual(git(product, ['cat-file', '-e', 'HEAD:LICENSE']).code, 0)
      assert.equal(existsSync(join(product, 'LICENSE')), false)
      assert.equal(status(), '')
    })
    suite.test('packageManager notice printed', () => {
      fixture('manager')
      write(seed, 'package.json', '{"packageManager":"bun@2.0"}\n')
      advance()
      assert.match(passed(upgrade()), /packageManager moves/)
    })
    for (const large of [false, true]) {
      suite.test(
        large
          ? 'large workflow diff still stops token bump'
          : 'create-github-app-token bump stops before merge',
        () => {
          fixture(large ? 'large-token' : 'token')
          write(
            seed,
            `.github/workflows/${large ? 'a' : 'ci'}.yml`,
            'uses: actions/create-github-app-token@v3\n',
          )
          if (large) {
            write(
              product,
              '.github/workflows/z.yml',
              Array.from(
                { length: 5000 },
                (_, i) => `repository workflow padding ${String(i).padStart(5, '0')}\n`,
              ).join(''),
            )
            pg('add', '.github/workflows/z.yml')
            pg('commit', '-qm', 'repository-workflow')
          }
          advance()
          const before = head()
          refused(upgrade(), /establish the effective CI_APP_ID/)
          assert.equal(head(), before)
          assert.equal(mergeHead(), false)
        },
      )
    }
    // go-silex/unkillable-kit#613: the step leaves ci.yml for land.yml; the diff re-adds `uses:`.
    function moveTokenStep(pin: string) {
      const flow = (name: string, bytes: string) => write(seed, `.github/workflows/${name}`, bytes)
      const mint = (v: string) => `      - uses: actions/create-github-app-token@${v}\n`
      const revoke = 'jobs:\n  revoke:\n    steps:\n      - run: revoke\n'
      fixture(`token-moved-${pin}`, false, () => flow('ci.yml', revoke + mint('v3')))
      flow('ci.yml', revoke)
      flow('land.yml', `jobs:\n  land:\n    steps:\n${mint(pin)}`)
      advance()
      return head()
    }
    suite.test('moved token step keeps pin', () => {
      const before = moveTokenStep('v3')
      assert.doesNotMatch(passed(upgrade()), /CI_APP_ID/)
      assert.notEqual(head(), before)
      assert.equal(mergeHead(), false)
    })
    suite.test('changed token pin stops', () => {
      const before = moveTokenStep('v4')
      refused(upgrade(), /new actions\/create-github-app-token pin \(actions\/create/)
      assert.equal(head(), before)
      assert.equal(mergeHead(), false)
    })
    for (const [name, label, hoist, variable, notice] of [
      [
        'lock',
        'lock-ranges failure leaves merge open without commit',
        false,
        'FAIL_LOCK',
        /merge remains open/,
      ],
      [
        'frozen-fail',
        'frozen install failure leaves merge open with its own stop',
        true,
        'FAIL_FROZEN',
        /frozen install of the merged lock failed/,
      ],
      [
        'check-fail',
        'lock-ranges check failure leaves merge open',
        true,
        'FAIL_LOCK',
        /merge remains open/,
      ],
    ] as const) {
      suite.test(label, () => {
        fixture(name, hoist)
        advance()
        const before = head()
        refused(upgrade([], { [variable]: '1', ...(hoist ? { REAL_LOCK: '1' } : {}) }), notice)
        assert.equal(head(), before)
        assert.equal(mergeHead(), true)
      })
    }
    suite.test('upgrade commits install-stable staged lock', () => {
      fixture('stable-merge', true)
      advance()
      passed(upgrade([], { REAL_LOCK: '1' }))
      assert.equal(mergeHead(), false)
    })
    suite.test('working bun.lock dirty after staging is not committed', () => {
      fixture('dirty-after-check', true)
      advance()
      passed(upgrade([], { DIRTY_AFTER_CHECK: '1', REAL_LOCK: '1' }))
      assert.equal(mergeHead(), false)
      assert.notEqual(pg('status', '--porcelain', '--', 'bun.lock'), '')
    })
    suite.test('inherited LOCK_RANGES_ROOT decoy is ignored', () => {
      fixture('decoy-env', true)
      advance()
      write(
        dir,
        'decoy/bun.lock',
        '{"lockfileVersion":1,"workspaces":{"":{"name":"decoy","dependencies":{"left-pad":"^1.0.0"}}},"packages":{"left-pad":["left-pad@2.0.0","",{},"sha512-x"]}}\n',
      )
      const output = passed(upgrade([], { LOCK_RANGES_ROOT: join(dir, 'decoy'), REAL_LOCK: '1' }))
      assert.equal(mergeHead(), false)
      assert.doesNotMatch(output, /left-pad/)
    })
    suite.test('out-of-range staged resolution leaves merge open', () => {
      fixture('out-of-range', true)
      const lock = JSON.parse(readFileSync(join(seed, 'bun.lock'), 'utf8'))
      lock.workspaces['apps/a'].dependencies['kit-pin'] = '9.0.0'
      write(seed, 'bun.lock', `${JSON.stringify(lock, null, 2)}\n`)
      write(seed, 'apps/a/package.json', '{"name":"a","dependencies":{"kit-pin":"9.0.0"}}\n')
      sg('add', '-A')
      sg('commit', '-qm', 'out-of-range')
      push()
      const before = head()
      refused(upgrade([], { REAL_LOCK: '1' }), /does not satisfy the range|kit-pin/)
      assert.equal(head(), before)
      assert.equal(mergeHead(), true)
    })
    suite.test('hoisting-only layout commits through kit-upgrade', () => {
      fixture('hoist-upgrade', true)
      advance()
      passed(upgrade([], { REAL_LOCK: '1' }))
      assert.equal(mergeHead(), false)
      assert.equal(parents(), 3)
      passed(run('bun', [...flags, 'run', lockScript], { cwd: product, env }))
    })

    const report = () => passed(upgrade(['--check']))
    const changelogPointer = (tip: string) =>
      `Kit CHANGELOG at the cached tip: git show ${tip}:CHANGELOG.md`
    suite.test('--check uses cached upstream without fetching or writing', () => {
      fixture('check')
      advance()
      fetch()
      const cached = pg('rev-parse', 'upstream/main')
      write(seed, 'later', 'later\n')
      sg('add', 'later')
      sg('commit', '-qm', 'later')
      push()
      const before = head()
      const state = snapshot()
      const output = report()
      assert.match(output, /upgrade pending/)
      assert.match(output, /^Pending commits: 1$/m)
      assert.ok(output.split('\n').includes('Kit releases in range (oldest first): (none)'))
      assert.ok(output.split('\n').includes(changelogPointer(cached)))
      assert.equal(head(), before)
      assert.equal(pg('rev-parse', 'upstream/main'), cached)
      assert.deepEqual(snapshot(), state)
    })
    function feature(branch: string, path: string, bytes: string, subject: string, merge: string) {
      sg('checkout', '-qb', branch)
      write(seed, path, bytes)
      sg('add', path)
      sg('commit', '-qm', subject)
      sg('checkout', '-q', 'main')
      sg('merge', '-q', '--no-ff', '-m', merge, branch)
    }
    suite.test('--check reports pending merge subjects without writes', () => {
      fixture('check-report')
      feature('feature-one', 'one', 'one\n', 'feature-one', 'Merge first feature')
      feature('feature-two', 'second', 'second\n', 'feature-two', 'Merge second feature')
      push()
      fetch()
      const state = snapshot()
      const output = report()
      assert.match(output, /^Pending commits: 4$/m)
      assert.deepEqual(output.match(/^Merge .* feature$/gm), [
        'Merge first feature',
        'Merge second feature',
      ])
      assert.ok(output.split('\n').includes(changelogPointer(pg('rev-parse', 'upstream/main'))))
      assert.deepEqual(snapshot(), state)
    })
    suite.test(
      '--check lists only pending Kit release tags after entries move out of Unreleased',
      () => {
        fixture('check-releases')
        sg('tag', 'unkillable-kit/v0.1.0')
        sg('checkout', '-qb', 'outside')
        sg('commit', '-qm', 'not on Kit main', '--allow-empty')
        sg('tag', 'unkillable-kit/v9.0.0')
        sg('checkout', '-q', 'main')
        feature(
          'feature',
          'CHANGELOG.md',
          '# Changelog\n\n## Unreleased\n\n- Kit feature\n\n## unkillable-kit/v0.1.0 — 2026-11-21\n',
          'document Kit feature',
          'Merge Kit feature',
        )
        passed(
          git(seed, ['tag', '-am', 'first pending release', 'unkillable-kit/v0.1.1'], {
            env: { GIT_COMMITTER_DATE: '2026-11-22T01:00:00Z' },
          }),
        )
        sg('tag', 'other-kit/v0.1.1')
        write(
          seed,
          'CHANGELOG.md',
          '# Changelog\n\n## Unreleased\n\n## unkillable-kit/v0.1.2 — 2026-11-22\n\n- Kit feature\n\n## unkillable-kit/v0.1.0 — 2026-11-21\n',
        )
        sg('commit', '-qam', 'move the pending entry into a release')
        passed(
          git(seed, ['tag', '-am', 'second pending release', 'unkillable-kit/v0.1.2'], {
            env: { GIT_COMMITTER_DATE: '2026-11-22T02:00:00Z' },
          }),
        )
        push('--tags', 'main', 'outside')
        pg('fetch', '-q', '--tags', 'upstream')
        write(product, '.dev/stack.yml', 'release:\n  component: product-only\n')
        pg('commit', '-qam', 'use the Product tag namespace')
        const state = snapshot()
        const output = report()
        assert.match(
          output,
          /^Kit releases in range \(oldest first\): unkillable-kit\/v0\.1\.1, unkillable-kit\/v0\.1\.2$/m,
        )
        assert.match(output, /^Pending commits: 3$/m)
        assert.match(output, /^Merge Kit feature$/m)
        assert.ok(output.split('\n').includes(changelogPointer(pg('rev-parse', 'upstream/main'))))
        assert.deepEqual(snapshot(), state)
      },
    )
    suite.test('--check omits releases and prints one notice without release.component', () => {
      fixture('check-release-namespace-missing')
      write(seed, '.dev/stack.yml', 'landing:\n  component: not-a-release\n')
      advance()
      fetch()
      const output = report()
      assert.equal(output.match(/^Kit release tags not reported:/gm)?.length, 1)
      assert.doesNotMatch(output, /^Kit releases in range/m)
    })
    suite.test('--check reads the remote-tracking ref, not a local branch of the same name', () => {
      fixture('check-ref-shadow')
      advance()
      fetch()
      const tip = pg('rev-parse', upstream)
      pg('branch', 'upstream/main', 'HEAD')
      const output = report()
      assert.match(output, /^Pending commits: 1$/m)
      assert.ok(output.split('\n').includes(changelogPointer(tip)))
    })
    suite.test('--check omits the CHANGELOG pointer when the tip has no CHANGELOG', () => {
      fixture('check-changelog-removed')
      sg('rm', '-q', 'CHANGELOG.md')
      sg('commit', '-qm', 'remove changelog')
      push()
      fetch()
      const output = report()
      assert.match(output, /upgrade pending/)
      assert.doesNotMatch(output, /^Kit CHANGELOG at the cached tip/m)
    })
    suite.test(
      '--check omits the CHANGELOG pointer when the tip entry is not a regular file',
      () => {
        fixture('check-changelog-not-file')
        sg('rm', '-q', 'CHANGELOG.md')
        write(seed, 'CHANGELOG.md/2026.md', 'entry\n')
        sg('add', 'CHANGELOG.md')
        sg('commit', '-qm', 'changelog directory')
        push()
        fetch()
        const output = report()
        assert.match(output, /upgrade pending/)
        assert.doesNotMatch(output, /^Kit CHANGELOG at the cached tip/m)
        sg('rm', '-rq', 'CHANGELOG.md')
        symlinkSync('docs/news.md', join(seed, 'CHANGELOG.md'))
        sg('add', 'CHANGELOG.md')
        sg('commit', '-qm', 'changelog symlink')
        push()
        fetch()
        assert.doesNotMatch(report(), /^Kit CHANGELOG at the cached tip/m)
      },
    )
    suite.test('a local branch named like the tracking ref is never merged or pinned', () => {
      fixture('ref-decoy')
      advance()
      fetch()
      pg('config', 'remote.upstream.fetch', '+refs/heads/main:refs/remotes/upstream/vendor/main')
      pg('update-ref', '-d', upstream)
      pg(
        'update-ref',
        `refs/heads/${upstream}`,
        pg('commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'unpublished local commit'),
      )
      const before = head()
      for (const args of [['--check'], []])
        refused(upgrade(args), /refs\/remotes\/upstream\/main is missing/, 1)
      assert.equal(head(), before)
      assert.equal(mergeHead(), false)
    })
    suite.test('--check stops clearly when the cached tip tree is not local', () => {
      fixture('check-missing-tree')
      advance()
      passed(git(remote, ['config', 'uploadpack.allowFilter', 'true']))
      const base = sg('rev-parse', 'HEAD^')
      push(`${base}:refs/heads/base`)
      rmSync(product, { recursive: true })
      sg('clone', '-q', '--filter=tree:0', '--branch', 'base', `file://${remote}`, product)
      initProduct()
      assert.notEqual(
        git(product, ['cat-file', '-e', sg('rev-parse', 'HEAD^{tree}')], {
          env: { GIT_NO_LAZY_FETCH: '1' },
        }).code,
        0,
      )
      const pack = join(product, '.git/objects/pack')
      const before = readdirSync(pack).sort()
      const output = refused(
        upgrade(['--check']),
        /cannot compare package\.json with the cached upstream\/main/,
        1,
      )
      assert.doesNotMatch(output, /do not restart an open merge/)
      assert.deepEqual(readdirSync(pack).sort(), before)
    })
    suite.test('--check prints the packageManager notice before a workflow preflight stop', () => {
      fixture('check-notice-before-stop')
      write(seed, 'package.json', '{"packageManager":"bun@2.0"}\n')
      sg('add', 'package.json')
      sg('commit', '-qm', 'bun bump')
      push()
      fetch()
      const output = refused(
        upgrade(
          ['--check'],
          wrappedGit(`if (args[0] === 'grep' && !args.includes('HEAD')) {
  console.error('fatal: unable to read workflow blob'); process.exit(128)
}`),
        ),
        /cannot read \.github\/workflows at the cached upstream\/main/,
        1,
      )
      assert.match(output, /^packageManager moves:/m)
      assert.doesNotMatch(output, /do not restart an open merge/)
    })
    suite.test('--check names a tracking ref that does not point to a commit', () => {
      fixture('check-ref-not-commit')
      const blob = passed(
        git(product, ['hash-object', '-w', '--stdin'], { stdin: 'not-a-commit\n' }),
      )
      pg('update-ref', upstream, blob)
      refused(upgrade(['--check']), /refs\/remotes\/upstream\/main does not point to a commit/, 1)
    })
    suite.test('--check caps merge subjects at 50', () => {
      fixture('check-caps')
      for (let i = 1; i <= 51; i++)
        feature(`cap-${i}`, `cap-${i}`, `cap-${i}\n`, `cap-${i}`, `Merge cap ${i}`)
      push()
      fetch()
      const output = report()
      const merges =
        output
          .split('First-parent merge subjects (oldest first):\n')[1]
          ?.split(/\n(?:Kit |upgrade pending|shallow|pending range)/)[0] ?? ''
      assert.equal(merges.match(/^Merge cap /gm)?.length, 50)
      assert.equal(merges.split('\n').at(-1), '… 1 more')
    })
    suite.test('--check lists only first-parent merges', () => {
      fixture('check-second-parent')
      sg('checkout', '-qb', 'feature')
      write(seed, 'feature', 'feature\n')
      sg('add', 'feature')
      sg('commit', '-qm', 'feature')
      sg('checkout', '-qb', 'feature-side')
      write(seed, 'side', 'side\n')
      sg('add', 'side')
      sg('commit', '-qm', 'side')
      sg('checkout', '-q', 'feature')
      sg('merge', '-q', '--no-ff', '-m', 'Merge side into feature', 'feature-side')
      sg('checkout', '-q', 'main')
      sg('merge', '-q', '--no-ff', '-m', 'Merge feature', 'feature')
      push()
      fetch()
      const output = report()
      assert.match(output, /^Merge feature$/m)
      assert.doesNotMatch(output, /Merge side into feature/)
    })
    suite.test('--check excludes already-inherited merge-base side history', () => {
      fixture('check-multi-base')
      const base = sg('rev-parse', 'HEAD')
      feature('tip-a', 'a-file', 'a\n', 'tip-a', 'Merge tip A')
      push()
      fetch()
      pg('merge', '-q', '--no-edit', 'upstream/main')
      write(
        product,
        inherit,
        `{"version":1,"upstreamCommit":"${pg('rev-parse', 'upstream/main')}"}\n`,
      )
      pg('add', inherit)
      pg('commit', '-qm', 'pin after A')
      sg('checkout', '-qb', 'tip-b', base)
      write(seed, 'b-file', 'b\n')
      sg('add', 'b-file')
      sg('commit', '-qm', 'tip-b')
      const tipB = sg('rev-parse', 'tip-b')
      push('tip-b:tip-b')
      pg('fetch', '-q', 'upstream', 'tip-b')
      pg('merge', '-q', '--no-edit', 'FETCH_HEAD')
      write(product, inherit, `{"version":1,"upstreamCommit":"${tipB}"}\n`)
      pg('add', inherit)
      pg('commit', '-qm', 'merged B into product')
      sg('checkout', '-q', 'main')
      sg('merge', '-q', '--no-ff', '-m', 'Merge tip B', 'tip-b')
      write(seed, 'join', 'join\n')
      sg('add', 'join')
      sg('commit', '-qm', 'kit join follow-up')
      push()
      fetch()
      const output = report()
      assert.doesNotMatch(output, /Merge tip A/)
      assert.match(output, /^Pending commits:/m)
    })
    suite.test('--check reports unrelated histories without ERR trap', () => {
      fixture('check-unrelated')
      sg('checkout', '--orphan', 'unrelated')
      sg('rm', '-rfq', '.')
      write(seed, 'only', 'unrelated\n')
      sg('add', 'only')
      sg('commit', '-qm', 'unrelated-root')
      sg('branch', '-M', 'main')
      push('-f', 'main')
      fetch()
      const output = report()
      assert.match(output, /upgrade pending/)
      assert.match(output, /^Pending commits:/m)
      assert.doesNotMatch(output, /do not restart an open merge/)
    })
    suite.test('--check skips the report on a shallow clone', () => {
      fixture('check-shallow')
      advance()
      rmSync(product, { recursive: true })
      sg('clone', '-q', '--depth', '1', `file://${remote}`, product)
      initProduct()
      write(seed, 'shallow-later', 'shallow-later\n')
      sg('add', 'shallow-later')
      sg('commit', '-qm', 'shallow-later')
      push()
      pg('fetch', '-q', '--depth', '1', 'upstream', 'main')
      assert.equal(pg('rev-parse', '--is-shallow-repository'), 'true')
      const output = report()
      assert.match(output, /shallow clone: pending range not reported/)
      assert.doesNotMatch(output, /^Pending commits:/m)
    })
    suite.test('--check reports an unreadable pending range without ERR', () => {
      fixture('check-unreadable')
      advance()
      fetch()
      const output = passed(
        upgrade(
          ['--check'],
          wrappedGit(`if ((args[0] === 'rev-list' && args.includes('--count')) ||
    (args[0] === 'log' && args.includes('--first-parent') && args.includes('--merges'))) {
  console.error('fatal: revision walk setup failed'); process.exit(128)
}`),
        ),
      )
      assert.match(output, /pending range not readable from local history/)
      assert.match(output, /upgrade pending/)
      assert.doesNotMatch(output, /^Pending commits:/m)
      assert.match(output, /^Kit CHANGELOG at the cached tip: git show /m)
      assert.doesNotMatch(output, /do not restart an open merge/)
    })
    suite.test('--check fails closed when git status cannot read the tree', () => {
      fixture('check-status-fail')
      advance()
      fetch()
      const output = refused(
        upgrade(
          ['--check'],
          wrappedGit(`if (args[0] === 'status') {
  console.error('fatal: unable to read tree'); process.exit(128)
}`),
        ),
        /cannot read the working tree state/,
        1,
      )
      assert.doesNotMatch(output, /upgrade pending/)
    })
    suite.test('--check skips textconv and writes no textconv notes', () => {
      fixture('check-textconv')
      write(seed, 'package.json', '{"packageManager":"bun@1.0","name":"kit"}\n')
      sg('add', 'package.json')
      sg('commit', '-qm', 'pending change for textconv')
      push()
      fetch()
      write(product, '.git/info/attributes', 'package.json diff=manifest\n')
      pg('config', 'diff.manifest.textconv', 'cat')
      pg('config', 'diff.manifest.cachetextconv', 'true')
      const state = snapshot()
      report()
      assert.equal(pg('for-each-ref', 'refs/notes/textconv/*'), '')
      assert.deepEqual(snapshot(), state)
    })
    suite.test('--check uses captured tip for token-pin notice', () => {
      fixture('check-token-tip')
      write(seed, '.github/workflows/ci.yml', 'uses: actions/create-github-app-token@v3\n')
      sg('add', '.github/workflows/ci.yml')
      sg('commit', '-qm', 'token pin tip')
      push()
      fetch()
      assert.doesNotMatch(
        refused(upgrade(['--check']), /establish the effective CI_APP_ID/),
        /^Pending commits:/m,
      )
    })
    suite.test('--check keeps the tip captured before preflight', () => {
      fixture('check-sticky-tip')
      write(seed, 'tip-a', 'tip-a\n')
      sg('add', 'tip-a')
      sg('commit', '-qm', 'tip A')
      push()
      const tipA = sg('rev-parse', 'HEAD')
      write(seed, '.github/workflows/ci.yml', 'uses: actions/create-github-app-token@v3\n')
      write(seed, 'tip-b', 'tip-b\n')
      sg('add', '.github/workflows/ci.yml', 'tip-b')
      sg('commit', '-qm', 'tip B token')
      push()
      const tipB = sg('rev-parse', 'HEAD')
      fetch()
      pg('update-ref', upstream, tipA)
      const extra = wrappedGit(`
const flip = ${JSON.stringify(join(dir, 'tip-flip'))}
const flipped = ${JSON.stringify(join(dir, 'tip-flipped'))}
if (existsSync(flip) && !existsSync(flipped)) {
  writeFileSync(flipped, '')
  const update = spawnSync(${JSON.stringify(gitExe)}, ['update-ref', '${upstream}', '${tipB}'], { stdio: 'inherit' })
  if (update.status !== 0) process.exit(update.status ?? 1)
}
if (args.some((arg) => arg.includes('upstream/main')) && !existsSync(flip)) writeFileSync(flip, '')
`)
      const output = passed(upgrade(['--check'], extra))
      assert.match(output, /^Pending commits: 1$/m)
      assert.ok(output.split('\n').includes(changelogPointer(tipA)))
      assert.doesNotMatch(output, /establish the effective CI_APP_ID/)
      assert.equal(pg('rev-parse', 'upstream/main'), tipB)
    })
    suite.test('--check leaves current output unchanged', () => {
      fixture('check-current')
      assert.equal(report(), 'already up to date with upstream/main')
    })
    suite.test('check refuses missing upstream', () => {
      fixture('missing-upstream')
      pg('remote', 'remove', 'upstream')
      refused(upgrade(['--check']))
    })
    suite.test('override without sentinel refused without writes', () => {
      fixture('sentinel')
      const before = head()
      refused(
        upgrade([], { KIT_UPGRADE_HARNESS_SENTINEL: undefined }),
        /requires a test harness sentinel/,
      )
      assert.equal(head(), before)
      assert.equal(status(), '')
    })
    suite.test('in-progress merge refused', () => {
      fixture('merge')
      write(product, '.git/MERGE_HEAD', `${head()}\n`)
      refused(upgrade(), /finish any in-progress merge/)
      assert.equal(mergeHead(), true)
    })
    for (const [signal, code] of [
      ['SIGINT', 130],
      ['SIGTERM', 143],
    ] as const) {
      suite.test(`--check propagates ${signal} from Git without reporting success`, () => {
        fixture(`child-${signal}`)
        advance()
        fetch()
        const extra = wrappedGit(
          `if (args[0] === 'merge-base') process.kill(process.pid, '${signal}')`,
        )
        assert.doesNotMatch(
          refused(upgrade(['--check'], extra), undefined, code),
          /upgrade pending|already up to date/,
        )
      })
    }
    suite.test('rejects a root path reported as undecodable bytes before doing any work', () => {
      fixture('non-utf8')
      const state = snapshot()
      const extra = wrappedGit(`if (args.includes('--show-toplevel')) {
  process.stdout.write(Buffer.from([47, 255, 10])); process.exit(0)
}`)
      refused(upgrade([], extra), /Git reported a path that is not valid UTF-8/, 1)
      assert.deepEqual(snapshot(), state)
      assert.equal(existsSync(join(dir, 'bun.log')), false)
    })
    suite.test(
      'rejects a newline-terminated checkout path instead of opening the truncated path',
      () => {
        fixture('newline-root')
        const state = snapshot()
        const next = `${product}\n`
        pg('clone', '-q', remote, next)
        const result = run('bun', [...flags, upgradeScript], { cwd: next, env })
        assert.equal(result.code, 1, result.stdout)
        assert.match(result.stderr, /Git reported a path ending in a newline/)
        assert.deepEqual(snapshot(), state)
      },
    )
    const directSignal = 'SIGTERM reaches the active child and leaves the uncommitted merge open'
    try {
      fixture('signal-open-merge')
      advance()
      const before = head()
      const interrupted = join(tmp, 'child-interrupted')
      const blockingBun = join(dir, 'blocking-bun')
      write(
        dir,
        'blocking-bun',
        `#!${process.execPath}
import { writeFileSync } from 'node:fs'
const timer = setInterval(() => {}, 60_000)
process.on('SIGTERM', () => {
  writeFileSync(${JSON.stringify(interrupted)}, '')
  clearInterval(timer)
  process.exit(143)
})
console.log('frozen install started')
`,
        0o755,
      )
      const worker = spawn(process.execPath, [...flags, upgradeScript], {
        cwd: product,
        env: { ...env, KIT_UPGRADE_BUN: blockingBun },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      const { promise, resolve: closed, reject } = Promise.withResolvers<number | null>()
      let output = ''
      let sent = false
      worker.stdout.on('data', (chunk: Buffer) => {
        output += chunk.toString()
        if (!sent && output.includes('frozen install started\n')) {
          sent = true
          worker.kill('SIGTERM')
        }
      })
      worker.stderr.on('data', (chunk: Buffer) => {
        output += chunk.toString()
      })
      const timeout = setTimeout(() => worker.kill('SIGTERM'), 3_000)
      worker.once('error', reject)
      worker.once('close', closed)
      try {
        assert.equal(await promise, 143, output)
      } finally {
        clearTimeout(timeout)
      }
      assert.equal(sent, true)
      assert.equal(existsSync(interrupted), true)
      assert.equal(head(), before)
      assert.equal(mergeHead(), true)
      suite.report(directSignal, true)
    } catch (error) {
      suite.report(directSignal, false, error)
    }
  },
)
