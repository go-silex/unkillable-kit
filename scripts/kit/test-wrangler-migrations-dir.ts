import './lib/hermetic-git-preload'

import assert from 'node:assert/strict'
import { cpSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { declareOmission, LOADER_FILES } from './lib/omission-fixture.ts'
import {
  run as bun,
  CONFIG,
  expectExit,
  gate,
  git,
  ROOT,
  suite,
  write,
} from './lib/quality-gate-fixture'
import { wranglerConfigs } from './lib/wrangler-d1.ts'

const CHECKER = 'check-wrangler-migrations-dir.ts'
const APP = 'apps/foo-api'
const CFG = `${APP}/wrangler.toml`
const BAD = '../../packages/auth/migrations'
const FORBIDDEN = 'packages/ is never an apply path'
const OK = 'check-wrangler-migrations-dir: OK'
const ZONES = 'config/kit/zero-edit-zones.json'
const KIT_APPS = ['example-api', 'example-web', 'mcp-example', 'starter-api', 'starter-web']
const STARTER = 'apps/starter-api'
const SKIP_STARTER =
  'wrangler-migrations:check: skipped config discovery for omitted Kit App starter-api'
const binding = (dir?: string, name = 'foo-api', env = '') => `name = "${name}"
[[d1_databases]]
binding = "DB"
${dir === undefined ? 'database_name = "foo"\n' : `migrations_dir = "${dir}"\n`}${env}`
const envBinding = (dir: string) => `
[[env.production.d1_databases]]
binding = "DB"
migrations_dir = "${dir}"
`
const config = (tree: string, text: string, path = CFG) => write(join(tree, path), text)

suite('CP-KIT-SCHEMA wrangler migrations_dir', (tmp, test) => {
  function tree(name: string, ...dirs: string[]) {
    const root = join(tmp, name)
    for (const dir of dirs) mkdirSync(join(root, dir), { recursive: true })
    write(
      join(root, ZONES),
      JSON.stringify({
        version: 1,
        protected_prefixes: ['apps/example-api/', `${STARTER}/`],
        omittable_apps: ['starter-api'],
      }),
    )
    write(join(root, 'apps/example-api/package.json'), '{"name":"example-api"}')
    write(join(root, STARTER, 'package.json'), '{"name":"starter-api"}')
    return root
  }
  function check(name: string, root: string, code: number, tag: string) {
    test(name, () => {
      const result = gate(root, CHECKER, { WRANGLER_MIG_ROOT: root })
      expectExit(result, code, tag)
      if (code === 0) assert.match(result.output, /[1-9][0-9]* wrangler files/)
    })
  }

  const ok = tree('ok', 'packages/auth/migrations', `${APP}/migrations`)
  config(ok, binding('migrations'))
  check('app-local migrations_dir → 0', ok, 0, OK)

  // Even ignored generated configs are potential Wrangler inputs.
  const scratch = tree('scratch', 'packages/auth/migrations', `${APP}/migrations`, `${APP}/.tmp`)
  git(scratch, 'init', '-q')
  write(join(scratch, '.gitignore'), '.tmp/\n')
  cpSync(join(ok, CFG), join(scratch, CFG))
  config(scratch, binding(`../${BAD}`, 'generated'), `${APP}/.tmp/wrangler.toml`)
  git(scratch, 'add', '.gitignore', CFG)
  check('git-ignored config under .tmp/ → 1', scratch, 1, FORBIDDEN)

  const badToml = tree('bad-toml', 'packages/auth/migrations', APP)
  config(badToml, binding(BAD))
  check('toml packages/auth/migrations → 1', badToml, 1, FORBIDDEN)

  // ADR-0027 D9: the Kit SQL source is Package data, never a Wrangler journal.
  const source = tree('kit-source', 'packages/db/kit-schema', `${APP}/migrations`)
  config(source, binding('../../packages/db/kit-schema'))
  check('toml packages/db/kit-schema → 1', source, 1, FORBIDDEN)
  const sourceEnv = tree('kit-source-env', 'packages/db/kit-schema', `${APP}/migrations`)
  config(sourceEnv, binding('migrations', 'foo-api', envBinding('../../packages/db/kit-schema')))
  check('env packages/db/kit-schema → 1', sourceEnv, 1, FORBIDDEN)

  for (const ext of ['jsonc', 'json']) {
    const root = tree(
      ext === 'jsonc' ? 'bad-json' : 'bad-json-plain',
      'packages/auth/migrations',
      APP,
    )
    config(
      root,
      `{
  "name": "foo-api",
  "d1_databases": [
    { "binding": "DB", "migrations_dir": "${BAD}" }
  ]
}\n`,
      `${APP}/wrangler.${ext}`,
    )
    check(`${ext} packages/auth/migrations → 1`, root, 1, FORBIDDEN)
  }

  const badPkg = tree('bad-pkg', 'packages/auth/migrations')
  config(
    badPkg,
    'name = "auth-sketch"\n[[d1_databases]]\nbinding = "DB"\n',
    'packages/auth/wrangler.toml',
  )
  check('wrangler under packages/ → 1', badPkg, 1, 'wrangler config lives under packages/')

  const badEnv = tree('bad-env', 'packages/flows/migrations', `${APP}/migrations`)
  config(badEnv, binding('migrations', 'foo-api', envBinding('../../packages/flows/migrations')))
  check('env.production sketch dir → 1', badEnv, 1, FORBIDDEN)

  const prod = tree(
    'prod',
    'packages/auth',
    'apps/example-api/migrations',
    'apps/product-api/migrations',
  )
  for (const api of ['example-api', 'product-api']) {
    config(
      prod,
      binding('migrations', api, envBinding('migrations').trimStart()),
      `apps/${api}/wrangler.toml`,
    )
  }
  for (const web of ['example-web', 'product-web'])
    config(prod, 'name = "web"\n', `apps/${web}/wrangler.toml`)
  check('product extra wrangler files → 0', prod, 0, 'OK (4 wrangler files')

  const prodSketch = tree(
    'prod-sketch',
    'packages/auth/migrations',
    'apps/example-api/migrations',
    'apps/product-api',
  )
  config(prodSketch, binding('migrations', 'example-api'), 'apps/example-api/wrangler.toml')
  config(prodSketch, binding(BAD, 'product-api'), 'apps/product-api/wrangler.toml')
  for (const web of ['example-web', 'product-web'])
    config(prodSketch, 'name = "web"\n', `apps/${web}/wrangler.toml`)
  check('product tree sketch dir → 1', prodSketch, 1, FORBIDDEN)

  test('Wrangler discovery prunes an omitted prefix before descending', () => {
    const root = tree('discovery')
    const kept = `${STARTER}-product/wrangler.toml`
    config(root, 'name = "kept"', kept)
    config(root, 'name = "omitted"', `${STARTER}/wrangler.toml`)
    if (process.platform === 'linux') {
      const badName = Buffer.concat([Buffer.from(`${root}/${STARTER}/`), Buffer.from([0xff])])
      writeFileSync(badName, '')
    }
    assert.deepEqual(wranglerConfigs(root, new Set([join(root, STARTER)])), [join(root, kept)])
  })

  function omittedProduct(name: string, omitted = ['starter-api']) {
    const root = tree(name, 'packages/auth', `${APP}/migrations`)
    const kitConfig = 'apps/example-api/wrangler.toml'
    config(root, binding('migrations'), kitConfig)
    config(root, binding(BAD), `${STARTER}/wrangler.toml`)
    if (omitted.includes('example-api')) {
      write(
        join(root, ZONES),
        JSON.stringify({
          version: 1,
          protected_prefixes: KIT_APPS.map((app) => `apps/${app}/`),
          omittable_apps: KIT_APPS,
        }),
      )
      for (const app of KIT_APPS)
        write(join(root, 'apps', app, 'package.json'), JSON.stringify({ name: app }))
      config(root, 'name = "mcp-example"\n', 'apps/mcp-example/worker/wrangler.preview.toml')
      write(join(root, 'apps/product-web/package.json'), '{"name":"product-web"}')
      write(join(root, 'config/product/coverage-partitions.txt'), 'apps/product-web 2\n')
    }
    write(join(root, '.gitignore'), 'dist/\n')
    write(join(root, 'package.json'), '{"workspaces":["apps/*"]}')
    git(root, 'init', '-q')
    git(root, 'remote', 'add', 'origin', 'https://example.invalid/fixture/product')
    git(root, 'add', '-A')
    git(
      root,
      '-c',
      'user.name=Kit Fixture',
      '-c',
      'user.email=kit@example.com',
      'commit',
      '-qm',
      'Kit',
    )
    const head = Bun.spawnSync(['git', 'rev-parse', 'HEAD'], { cwd: root })
    assert.equal(head.exitCode, 0, head.stderr.toString())
    declareOmission(root, head.stdout.toString().trim(), omitted)
    git(root, 'add', '-A')
    git(
      root,
      '-c',
      'user.name=Kit Fixture',
      '-c',
      'user.email=kit@example.com',
      'commit',
      '-qm',
      'Product',
    )
    return root
  }

  test('web-only Product with every Kit App omitted accepts zero Wrangler configs', () => {
    const root = omittedProduct('web-only', KIT_APPS)
    const result = gate(root, CHECKER, { WRANGLER_MIG_ROOT: root })
    expectExit(
      result,
      0,
      'wrangler-migrations:check: no Wrangler config; every Kit App shipping one is omitted (example-api, mcp-example, starter-api)\n',
    )
  })

  test('Product with zero Wrangler configs refuses an unreadable inherited commit', () => {
    const root = omittedProduct('missing-inherited-commit', KIT_APPS)
    write(join(root, 'config/product/inheritance.json'), `{"upstreamCommit": "${'1'.repeat(40)}"}`)
    expectExit(gate(root, CHECKER, { WRANGLER_MIG_ROOT: root }), 1, /git show failed/)
  })

  test('Product omission preserves config validation and rejects a real leftover', () => {
    const root = omittedProduct('mixed-omission')
    const kitConfig = 'apps/example-api/wrangler.toml'
    config(root, 'unparseable = [', `${STARTER}/dist/wrangler.toml`)
    const runGate = () => gate(root, CHECKER, { WRANGLER_MIG_ROOT: root })
    const result = runGate()
    expectExit(result, 0, 'OK (1 wrangler files')
    assert.ok(result.output.includes(`${SKIP_STARTER}\n`), result.output)

    config(root, binding(BAD), kitConfig)
    expectExit(runGate(), 1, FORBIDDEN)
    config(root, binding('migrations'), kitConfig)
    config(root, binding(BAD))
    expectExit(runGate(), 1, join(root, CFG))
    rmSync(join(root, kitConfig))
    rmSync(join(root, CFG))
    expectExit(
      runGate(),
      1,
      'no wrangler config found — non-omitted Kit Apps shipping one at the inherited commit: example-api\n',
    )
    config(root, binding('migrations'), kitConfig)
    config(root, 'name = "leftover"', `${STARTER}/wrangler.toml`)
    expectExit(runGate(), 1, `starter-api: declared omitted but present: ${STARTER}/wrangler.toml`)
  })

  const omittedJournal = 'refuses a migration journal under omitted Kit App starter-api'
  for (const [file, dir] of [
    ['configs/wrangler.toml', `../${STARTER}/migrations`],
    ['config/product/wrangler.toml', `../../${STARTER}/dist/migrations`],
    ['deploy/wrangler.toml', undefined],
  ] as const) {
    test(`Product refuses an omitted journal from ${file}`, () => {
      const root = omittedProduct(dirname(file).replace('/', '-'))
      config(root, binding(dir), file)
      const leftover = `${STARTER}/dist/migrations/0001.sql`
      write(join(root, leftover), 'CREATE TABLE ignored (id text);')
      if (!dir) symlinkSync(`../${dirname(leftover)}`, join(root, 'deploy/migrations'))
      const result = gate(root, CHECKER, { WRANGLER_MIG_ROOT: root })
      expectExit(result, 1, omittedJournal)
      assert.ok(result.output.includes(join(root, file)), result.output)
    })
  }

  test('Product SQL links may use retained files but not omitted App leftovers', () => {
    const root = omittedProduct('journal-entry')
    const journal = `${APP}/migrations/0001.sql`
    config(root, binding('migrations'))
    write(join(root, APP, 'retained.sql'), 'CREATE TABLE retained (id text);')
    symlinkSync('../retained.sql', join(root, journal))
    const check = () => gate(root, CHECKER, { WRANGLER_MIG_ROOT: root })
    expectExit(check(), 0, OK)

    const leftover = `${STARTER}/dist/migrations/0001.sql`
    write(join(root, leftover), 'CREATE TABLE omitted (id text);')
    rmSync(join(root, journal))
    symlinkSync(`../../starter-api/dist/migrations/0001.sql`, join(root, journal))
    expectExit(check(), 1, `${omittedJournal}: ${join(root, journal)}`)

    rmSync(join(root, leftover))
    symlinkSync(join(root, APP, 'retained.sql'), join(root, leftover))
    expectExit(check(), 1, `${omittedJournal}: ${join(root, journal)}`)
  })

  test('Product validates a Wrangler config linked to a retained file', () => {
    const root = omittedProduct('config-links')
    const check = () => gate(root, CHECKER, { WRANGLER_MIG_ROOT: root })
    const retained = `${APP}/retained.toml`
    config(root, binding('migrations'), retained)
    symlinkSync('retained.toml', join(root, CFG))
    expectExit(check(), 0, 'OK (2 wrangler files, 2 migrations_dir)')
    config(root, binding(BAD), retained)
    expectExit(check(), 1, FORBIDDEN)
  })

  test('Product refuses a Wrangler config linked into an omitted App', () => {
    const root = omittedProduct('omitted-config-link')
    const leftover = `${STARTER}/dist/wrangler.toml`
    config(root, binding('migrations'), leftover)
    config(root, binding('migrations'))
    rmSync(join(root, CFG))
    symlinkSync(join(root, leftover), join(root, CFG))
    expectExit(
      gate(root, CHECKER, { WRANGLER_MIG_ROOT: root }),
      1,
      `${omittedJournal}: ${join(root, CFG)}`,
    )
  })

  test('standalone --configs excludes ignored configs under omitted Kit Apps', () => {
    const root = omittedProduct('discovery-cli')
    config(root, 'name = "ignored"', `${STARTER}/dist/wrangler.toml`)
    const result = bun(root, [join(ROOT, 'scripts/kit/lib/wrangler-d1.ts'), '--configs', '.'])
    expectExit(result, 0)
    assert.equal(result.output.trim(), 'apps/example-api/wrangler.toml')
  })

  const split = tree('split-json', 'packages/auth/migrations', APP)
  config(
    split,
    `{
  "name": "foo-api",
  "d1_databases": [
    {
      "binding": "DB",
      "migrations_dir":
        "${BAD}"
    }
  ]
}\n`,
    `${APP}/wrangler.jsonc`,
  )
  check('split-line jsonc packages/auth/migrations → 1', split, 1, FORBIDDEN)

  const badParse = tree('bad-parse', 'packages/auth', APP)
  config(badParse, 'name = "foo-api"\nthis is not [ valid toml {{{\n')
  check('unparseable wrangler.toml → 1', badParse, 1, 'unparseable')

  const omitLink = tree('omit-symlink', 'packages/auth/migrations', APP)
  symlinkSync(BAD, join(omitLink, APP, 'migrations'))
  config(omitLink, binding())
  check('omitted migrations_dir symlink to packages/ → 1', omitLink, 1, FORBIDDEN)

  const linkParent = tree('symlink-parent', 'packages/auth', APP)
  symlinkSync('../../packages/auth', join(linkParent, APP, 'link'))
  config(linkParent, binding('link/../missing/migrations'))
  check('symlink then parent and missing target → 1', linkParent, 1, FORBIDDEN)

  const missingParent = tree('missing-parent', 'packages', APP)
  config(missingParent, binding('../../packages/missing/../auth/migrations'))
  check('missing component then parent → 1', missingParent, 1, FORBIDDEN)

  const safeMissing = tree('safe-missing', 'packages', APP)
  config(safeMissing, binding('missing/../migrations'))
  check('missing local path → 0', safeMissing, 0, OK)

  const loop = tree('symlink-loop', 'packages', APP)
  symlinkSync('loop', join(loop, APP, 'loop'))
  config(loop, binding('loop/migrations'))
  check('symlink loop fails closed → 1', loop, 1, 'cannot resolve migrations_dir')

  const omitLocal = tree('omit-local', 'packages/auth', `${APP}/migrations`)
  config(omitLocal, binding())
  check('omitted migrations_dir local dir → 0', omitLocal, 0, OK)

  const noPackages = tree('no-pkg', APP)
  config(noPackages, binding('migrations'))
  check('missing packages/ → 1', noPackages, 1, 'missing')
  check(
    'Kit tree with no Wrangler config → 1',
    tree('no-config', 'packages/auth/migrations', `${APP}/migrations`),
    1,
    'no wrangler config found — the scan is blind',
  )

  test('an exported WRANGLER_MIG_ROOT cannot re-point wrangler-migrations:check', () => {
    const bound = tree('bound', 'scripts/kit/lib')
    for (const dir of ['packages', 'apps', 'config'])
      cpSync(join(badToml, dir), join(bound, dir), { recursive: true })
    for (const path of [
      `scripts/kit/${CHECKER}`,
      'scripts/kit/lib/wrangler-d1.ts',
      'scripts/kit/lib/migration-order.ts',
      CONFIG,
      ...LOADER_FILES,
    ]) {
      mkdirSync(dirname(join(bound, path)), { recursive: true })
      cpSync(join(ROOT, path), join(bound, path))
    }
    const command = 'wrangler-migrations:check'
    const { scripts } = JSON.parse(readFileSync(`${ROOT}/package.json`, 'utf8'))
    write(join(bound, 'package.json'), JSON.stringify({ scripts: { [command]: scripts[command] } }))
    expectExit(
      bun(bound, ['--no-env-file', `--config=${CONFIG}`, 'run', command], {
        WRANGLER_MIG_ROOT: ok,
      }),
      1,
      FORBIDDEN,
    )
  })

  const newline = tree('newline', 'packages/auth', APP)
  config(newline, binding('migrations'), `${APP}/wrangler.line\nbreak.toml`)
  check('newline in Wrangler config pathname → 2', newline, 2, 'newline in Wrangler config path')

  if (process.platform === 'linux') {
    const rawName = tree('malformed-name', 'packages/auth', APP)
    const prefix = Buffer.from(`${rawName}/${APP}/wrangler.`)
    const rawFile = Buffer.concat([prefix, Buffer.from([0xff]), Buffer.from('.toml')])
    writeFileSync(rawFile, binding('migrations'))
    check('malformed UTF-8 in Wrangler config pathname → 1', rawName, 1, 'non-UTF-8 data')
  }
  const rawLink = tree('malformed-link', 'packages/auth', APP)
  symlinkSync(Buffer.from([0xff]), join(rawLink, APP, 'migrations'))
  config(rawLink, binding('migrations'))
  check('malformed UTF-8 in migrations symlink target → 1', rawLink, 1, 'non-UTF-8 data')

  test('raw-byte Wrangler root does not scan a clean replacement-character sibling', () => {
    const alias = tree('override-\uFFFD', 'packages/auth', APP)
    config(alias, binding('migrations'))
    assert.deepEqual(gate(alias, CHECKER, {}, ['WRANGLER_MIG_ROOT', `${tmp}/override-`, '']), {
      status: 2,
      output: 'check-wrangler-migrations-dir: WRANGLER_MIG_ROOT: ambiguous path encoding\n',
    })
  })

  test('invalid config byte reports only its offset, without earlier config values', () => {
    const root = tree('config-encoding', 'packages/auth', APP)
    const canary = 'fixture-secret'
    const prefix = Buffer.from(`${binding('migrations')}\n[vars]\nFIXTURE = "${canary}"\n# `)
    const file = join(root, CFG)
    writeFileSync(file, Buffer.concat([prefix, Buffer.from([0xff]), Buffer.from('\n')]))
    const result = gate(root, CHECKER, { WRANGLER_MIG_ROOT: root })
    assert.deepEqual(result, {
      status: 1,
      output:
        `error: ${file}: unparseable wrangler config\n` +
        `check-wrangler-migrations-dir: ${JSON.stringify(file)}: non-UTF-8 data at byte offset ${prefix.byteLength}\n` +
        'check-wrangler-migrations-dir: FAIL\n',
    })
  })
})
