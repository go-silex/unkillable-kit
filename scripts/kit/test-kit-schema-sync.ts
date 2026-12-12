#!/usr/bin/env bun
import { Database } from 'bun:sqlite'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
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
import { join, resolve } from 'node:path'
import { createGateLaunch } from './lib/gate-launch'
import { kitAppNames } from './lib/kit-apps'
import {
  editManifest,
  expectedSql,
  getManifest,
  manifestName,
  setupSchemaFixtures,
  sha,
  sqlNames,
  treeDigest,
  writeJson,
} from './lib/kit-schema-self-test'
import { testSchemaUpgrades } from './lib/kit-schema-upgrade-cases'
import { lifecycleFixtures } from './lib/lifecycle-self-test'

const root = resolve(import.meta.dir, '../..')
await lifecycleFixtures(import.meta.path, root, 'kit-schema-sync', (tmp, suite, env) => {
  const fixtures = setupSchemaFixtures(root, tmp, import.meta.path)
  const { app, copy, fixtureRoot, git, inventory, invoke, kitSql, modules, sourceRoot } = fixtures
  const core = modules.filter((m) => m.set === 'core')
  const seed = (dir: string, ...args: string[]) => {
    const result = invoke(dir, args)
    assert.equal(result.code, 0, result.stdout)
    return result
  }
  const count = (dir: string) => sqlNames(join(dir, 'migrations')).length
  const bytes = (dir: string) => readFileSync(join(dir, manifestName))
  const refused = (dir: string, text: RegExp, ...args: string[]) => {
    const result = invoke(dir, args)
    assert.equal(result.code, 1, result.stdout)
    assert.match(result.stdout, text)
  }
  const domain =
    '-- product domain\nCREATE TABLE IF NOT EXISTS acme_domain (id TEXT PRIMARY KEY);\n'
  suite.test('0 catalog 1:1 + kitSha256 pins match live SQL', () => {
    assert.ok(modules.length)
    assert.equal(sqlNames(kitSql).length, modules.length)
    for (const m of modules) assert.equal(sha(join(root, sourceRoot, m.file)), m.kitSha256, m.id)
    const baseline = git('show', 'origin/main:config/kit/kit-schema-modules.json')
    if (baseline.code === 0) {
      const prior = JSON.parse(baseline.stdout) as { modules: typeof modules }
      assert.ok(Array.isArray(prior.modules))
      const now = new Map(modules.map((m) => [m.id, m.kitSha256]))
      const drifted = prior.modules.filter(
        (m) => m?.id && m.kitSha256 && now.has(m.id) && now.get(m.id) !== m.kitSha256,
      )
      assert.deepEqual(
        drifted.map((m) => m.id),
        [],
        'published id hash changed vs origin/main',
      )
    }
  })

  const a1 = app('case1')
  for (const file of sqlNames(kitSql))
    copyFileSync(join(kitSql, file), join(a1, 'migrations', file))
  const before1 = count(a1)
  const adopt1 = invoke(a1, ['--modules', 'all', '--adopt'])
  suite.test('1 adopt exit 0', () => assert.equal(adopt1.code, 0, adopt1.stdout))
  suite.test('1 adopt writes 0 sql', () => {
    assert.equal(count(a1), before1)
    assert.equal(before1, modules.length)
  })
  suite.test('1 adopt records every catalog module', () =>
    assert.equal(Object.keys(getManifest(a1).modules).length, modules.length),
  )
  suite.test('1 adopt productFile stays 0001_init.sql', () =>
    assert.equal(getManifest(a1).modules.init?.productFile, 'migrations/0001_init.sql'),
  )
  suite.test('1 adopt does not rewrite 0001_init.sql', () =>
    assert.deepEqual(
      readFileSync(join(a1, 'migrations/0001_init.sql')),
      readFileSync(join(kitSql, '0001_init.sql')),
    ),
  )
  suite.test('1b adopt-all on 0001-0008 exits 1, writes 0', () => {
    const dir = app('case1b', 1, 8)
    refused(dir, /adopt unmatched/, '--modules', 'all', '--adopt')
    assert.equal(count(dir), 8)
    assert.ok(!existsSync(join(dir, 'migrations/0009_kit_organization_roles.sql')))
    assert.ok(!existsSync(join(dir, manifestName)))
  })

  const a2 = app('case2', 1, 8)
  const a2Seed = copy(join(a2, 'migrations'), 'case2-seed')
  suite.test('2 core records all catalog core modules', () => {
    seed(a2, '--modules', 'core')
    const { modules: recorded } = getManifest(a2)
    assert.equal(Object.keys(recorded).length, core.length)
    for (const id of ['better_auth_1_7_additive', 'api_keys_org_not_null']) {
      const path = recorded[id]?.productFile
      assert.ok(path && existsSync(join(a2, path)), id)
    }
    inventory(a2, a2Seed, 'core')
  })
  const a2d = app('case2-default')
  const a2dSeed = join(app('case2d-seed'), 'migrations')
  suite.test('2d fresh default composes core and audit and applies to SQLite', () => {
    seed(a2d)
    inventory(a2d, a2dSeed, 'core,audit')
    const db = new Database(':memory:')
    try {
      for (const file of sqlNames(join(a2d, 'migrations'))) {
        db.exec('BEGIN')
        db.exec(readFileSync(join(a2d, 'migrations', file), 'utf8'))
        db.exec('COMMIT')
      }
      assert.ok(
        db
          .query('SELECT name FROM sqlite_master WHERE type = ? AND name = ?')
          .get('table', 'rate_limit_buckets'),
      )
      assert.deepEqual(getManifest(a2d).sets?.sort(), ['audit', 'core'])
    } finally {
      db.close()
    }
  })
  const before2 = bytes(a2)
  suite.test('2 core-only recorded selection remains unchanged on default resync', () => {
    seed(a2)
    assert.deepEqual(bytes(a2), before2)
    inventory(a2, a2Seed, 'core')
  })
  const a2o = copy(a2d, 'case2-oidc')
  suite.test('2o OIDC password evidence omitted by default', () =>
    assert.equal(getManifest(a2o).modules.better_auth_oidc_fresh_login?.productFile, undefined),
  )
  suite.test('2o OIDC opt-in appends provider and password evidence in order', () => {
    seed(a2o, '--modules', 'core,audit,oidc_provider')
    const { modules: rows } = getManifest(a2o)
    const provider = rows.better_auth_oidc_provider?.productFile
    const evidence = rows.better_auth_oidc_fresh_login?.productFile
    assert.ok(provider && evidence && provider < evidence)
    inventory(a2o, a2dSeed, 'core,audit,oidc_provider')
  })
  suite.test('2 old empty sets remain byte-identical without audit on resync', () => {
    const dir = copy(a2, 'case2-old-default')
    editManifest(dir, (m) => {
      m.sets = []
    })
    const before = bytes(dir)
    seed(dir)
    assert.deepEqual(bytes(dir), before)
    inventory(dir, a2Seed, 'core')
  })
  suite.test('2 legacy manifest derives core only', () => {
    const dir = copy(a2, 'case2-legacy')
    editManifest(dir, (m) => {
      delete m.sets
    })
    seed(dir)
    inventory(dir, a2Seed, 'core')
    assert.deepEqual(getManifest(dir).sets, ['core'])
  })
  const a2n = app('case2-notifications', 1, 8)
  const a2nSeed = copy(join(a2n, 'migrations'), 'case2n-seed')
  suite.test('2n notifications omitted without opt-in', () => {
    seed(a2n, '--modules', 'core')
    assert.equal(getManifest(a2n).modules.notifications?.productFile, undefined)
    inventory(a2n, a2nSeed, 'core')
  })
  suite.test('2n notifications opt-in appends actual migration', () => {
    const before = count(a2n)
    seed(a2n, '--modules', 'core,notifications')
    const file = getManifest(a2n).modules.notifications?.productFile
    assert.ok(file && existsSync(join(a2n, file)))
    assert.equal(count(a2n), before + 2)
    inventory(a2n, a2nSeed, 'core,notifications')
    const name = '0023_notifications.sql'
    const deadline = '0031_notification_retry_deadline.sql'
    const deadlineFile = getManifest(a2n).modules.notification_retry_deadline?.productFile
    assert.ok(deadlineFile && existsSync(join(a2n, deadlineFile)))
    assert.deepEqual(
      readFileSync(join(a2n, file)),
      expectedSql('notifications', join(kitSql, name), `${sourceRoot}/${name}`),
    )
    assert.deepEqual(
      readFileSync(join(a2n, deadlineFile)),
      expectedSql(
        'notification_retry_deadline',
        join(kitSql, deadline),
        `${sourceRoot}/${deadline}`,
      ),
    )
  })

  const a3 = app('case3', 1, 8)
  seed(a3, '--modules', 'core')
  const before3 = count(a3)
  const audit = seed(a3, '--modules', 'core,audit')
  const auditFile = join(a3, getManifest(a3).modules.rate_limit_audit?.productFile ?? '')
  suite.test('3 writes audit migration with header and catalog payload', () => {
    assert.equal(audit.code, 0, audit.stdout)
    assert.ok(existsSync(auditFile))
    assert.equal(count(a3), before3 + 1)
    assert.deepEqual(
      readFileSync(auditFile),
      expectedSql(
        'rate_limit_audit',
        join(kitSql, '0010_rate_limit_audit.sql'),
        `${sourceRoot}/0010_rate_limit_audit.sql`,
      ),
    )
  })
  suite.test('3 second run writes 0', () => {
    seed(a3, '--modules', 'core,audit')
    assert.equal(count(a3), before3 + 1)
  })
  suite.test('3b missing manifest with headed files exits 1, no rewrite', () => {
    const before = readFileSync(auditFile)
    rmSync(join(a3, manifestName))
    refused(a3, /manifest missing while kit-schema headed files exist/, '--modules', 'core,audit')
    assert.equal(count(a3), before3 + 1)
    assert.deepEqual(readFileSync(auditFile), before)
    assert.ok(!existsSync(join(a3, manifestName)))
  })
  suite.test('4 writes 0010_kit_organization_roles.sql not 0009', () => {
    const dir = app('case4', 1, 8)
    writeFileSync(join(dir, 'migrations/0009_acme_domain.sql'), domain)
    const original = copy(join(dir, 'migrations'), 'case4-seed')
    seed(dir, '--modules', 'core,rbac')
    assert.ok(existsSync(join(dir, 'migrations/0010_kit_organization_roles.sql')))
    assert.ok(!existsSync(join(dir, 'migrations/0009_kit_organization_roles.sql')))
    assert.ok(existsSync(join(dir, 'migrations/0009_acme_domain.sql')))
    inventory(dir, original, 'core,rbac')
  })
  suite.test('5 mutated sha exits 1, no write', () => {
    const dir = app('case5', 1, 8)
    seed(dir, '--modules', 'core')
    editManifest(dir, (m) => {
      m.modules.init!.kitSha256 = 'deadbeef'.repeat(8)
    })
    const before = count(dir)
    refused(dir, /module init mutated/, '--modules', 'core')
    assert.equal(count(dir), before)
  })
  suite.test('6 dry-run prints planned files, writes nothing', () => {
    const dir = app('case6', 1, 8)
    const result = seed(dir, '--modules', 'core,audit', '--dry-run')
    for (const name of [
      '0009_kit_rate_limit_audit.sql',
      '0010_kit_better_auth_1_7_additive.sql',
      '0011_kit_api_keys_org_not_null.sql',
    ]) {
      assert.ok(result.stdout.includes(name), result.stdout)
      assert.ok(!existsSync(join(dir, 'migrations', name)))
    }
    assert.equal(count(dir), 8)
    assert.ok(!existsSync(join(dir, manifestName)))
  })
  suite.test('7 all on empty writes catalog-ordered kit_ files', () => {
    const dir = app('case7')
    seed(dir, '--modules', 'all')
    assert.equal(count(dir), modules.length)
    assert.equal(Object.keys(getManifest(dir).modules).length, modules.length)
    for (const [i, { id }] of modules.entries()) {
      const file = join(dir, 'migrations', `${String(i + 1).padStart(4, '0')}_kit_${id}.sql`)
      assert.equal(readFileSync(file, 'utf8').split('\n', 1)[0], `-- kit-schema: ${id}`)
    }
    assert.deepEqual(
      readFileSync(join(dir, 'migrations/0001_kit_init.sql')),
      expectedSql('init', join(kitSql, '0001_init.sql'), `${sourceRoot}/0001_init.sql`),
    )
  })

  const a8 = app('case8')
  suite.test('8 empty --modules exits 1', () => refused(a8, /empty/, '--modules', ''))
  suite.test('9 unknown set exits 1', () => refused(a8, /unknown module set/, '--modules', 'nope'))
  // Kit Apps are refused by their zones name, proven on fixture dirs under the fixture Kit root.
  // The fixture example-api journal holds byte-identical copies of the source, as the Kit's does.
  const fixtureJournal = join(fixtureRoot, 'apps/example-api/migrations')
  mkdirSync(fixtureJournal, { recursive: true })
  for (const file of sqlNames(kitSql)) copyFileSync(join(kitSql, file), join(fixtureJournal, file))
  for (const name of ['example-web', 'mcp-example'])
    mkdirSync(join(fixtureRoot, 'apps', name, 'migrations'), { recursive: true })
  // The catalog as it stood before ADR-0027 moved the source out of the journal.
  const preMoveCatalog = join(fixtureRoot, 'pre-move-catalog.json')
  writeJson(preMoveCatalog, { version: 1, source_root: 'apps/example-api/migrations', modules })
  const refusedKitApp = (target: string, name: string) => {
    const dir = join(fixtureRoot, 'apps', name)
    const before = treeDigest(dir)
    const result = invoke(target, ['--modules', 'core'], { catalog: preMoveCatalog })
    assert.equal(result.code, 1, result.stdout)
    assert.match(result.stdout, new RegExp(`refuse kit app apps/${name} \\(applied SSoT\\)`))
    assert.deepEqual(treeDigest(dir), before)
    assert.ok(!existsSync(join(dir, manifestName)))
  }
  suite.test('10 refuse --app <Kit root>/apps/example-api', () =>
    refusedKitApp(join(fixtureRoot, 'apps/example-api'), 'example-api'),
  )
  for (const name of ['example-api', 'example-web', 'mcp-example']) {
    suite.test(`10b refuse --app apps/${name} (relative)`, () => {
      assert.ok(!existsSync(join(tmp, 'apps')))
      refusedKitApp(`apps/${name}`, name)
    })
  }
  suite.test('43 a Product synced before the source move passes --check unchanged', () => {
    const dir = app('case43')
    const synced = invoke(dir, ['--modules', 'all'], { catalog: preMoveCatalog })
    assert.equal(synced.code, 0, synced.stdout)
    assert.equal(
      readFileSync(join(dir, 'migrations/0001_kit_init.sql'), 'utf8').split('\n')[2],
      '-- kit-source: apps/example-api/migrations/0001_init.sql',
    )
    const before = treeDigest(dir)
    for (const args of [['--check'], []]) {
      const result = invoke(dir, ['--modules', 'all', ...args])
      assert.equal(result.code, 0, result.stdout)
      assert.deepEqual(treeDigest(dir), before)
    }
  })
  suite.test('11b --modules all,nope exits 1', () =>
    refused(a8, /unknown module set/, '--modules', 'all,nope'),
  )
  suite.test('12 1000_domain + audit writes 0009_kit_* not 1001', () => {
    const dir = app('case12', 1, 8)
    writeFileSync(join(dir, 'migrations/1000_acme_domain.sql'), domain)
    seed(dir, '--modules', 'core,audit')
    assert.ok(existsSync(join(dir, 'migrations/0009_kit_rate_limit_audit.sql')))
    assert.ok(!existsSync(join(dir, 'migrations/1001_kit_rate_limit_audit.sql')))
    assert.ok(existsSync(join(dir, 'migrations/1000_acme_domain.sql')))
  })
  suite.test('11 adopt on mutated 0001 exits 1, no rewrite', () => {
    const dir = app('case11', 1, 8)
    const file = join(dir, 'migrations/0001_init.sql')
    appendFileSync(file, '\n-- corrupted\n')
    refused(dir, /adopt unmatched/, '--modules', 'core', '--adopt')
    assert.ok(!existsSync(join(dir, 'migrations/0009_kit_init.sql')))
    assert.match(readFileSync(file, 'utf8'), /corrupted/)
  })
  suite.test('13 catalog pin mismatch exits 1, no write', () => {
    const dir = app('case13', 1, 8)
    const catalog = join(tmp, 'bad-catalog.json')
    writeJson(catalog, {
      version: 1,
      source_root: sourceRoot,
      modules: modules.map((m, index) => (index === 0 ? { ...m, kitSha256: 'f'.repeat(64) } : m)),
    })
    const result = invoke(dir, ['--modules', 'core'], { catalog, real: true })
    assert.equal(result.code, 1, result.stdout)
    assert.match(result.stdout, /catalog pin mismatch/)
    assert.equal(count(dir), 8)
  })
  suite.test('14 missing manifest with headed files exits 1, no append', () => {
    const dir = app('case14', 1, 8)
    seed(dir, '--modules', 'core')
    seed(dir, '--modules', 'core,audit')
    const file = getManifest(dir).modules.rate_limit_audit?.productFile
    assert.ok(file && existsSync(join(dir, file)))
    appendFileSync(join(dir, file), '\n-- smuggled\n')
    rmSync(join(dir, manifestName))
    const before = treeDigest(dir)
    refused(dir, /manifest missing while kit-schema headed files exist/, '--modules', 'core,audit')
    assert.deepEqual(treeDigest(dir), before)
    assert.ok(!existsSync(join(dir, manifestName)))
  })
  const a15 = app('case15', 1, 8)
  suite.test('15 recorded body drifted exits 1, no write', () => {
    seed(a15, '--modules', 'core')
    appendFileSync(join(a15, 'migrations/0001_init.sql'), '\n-- mutated body\n')
    const before = count(a15)
    refused(a15, /body drifted/, '--modules', 'core')
    assert.equal(count(a15), before)
  })
  suite.test('16 recorded missing file exits 1', () => {
    const dir = app('case16', 1, 8)
    seed(dir, '--modules', 'core')
    rmSync(join(dir, 'migrations/0001_init.sql'))
    refused(dir, /recorded init missing/, '--modules', 'core')
  })
  suite.test('17 0999 pad + audit overflows, no 1000_kit_*', () => {
    const dir = app('case17', 1, 8)
    writeFileSync(join(dir, 'migrations/0999_pad.sql'), '-- pad\n')
    refused(dir, /kit migration band overflow/, '--modules', 'core,audit')
    assert.ok(!existsSync(join(dir, 'migrations/1000_kit_rate_limit_audit.sql')))
  })
  testSchemaUpgrades(suite, fixtures, a2, a15)
  suite.test('35 manifest directory refuses instead of nesting journal', () => {
    const dir = app('case35')
    mkdirSync(join(dir, manifestName))
    refused(dir, /manifest is a directory/, '--modules', 'core')
    refused(dir, /manifest is a directory/, '--modules', 'core', '--check')
    assert.equal(count(dir), 0)
  })
  if (process.platform === 'linux')
    suite.test('36 SQL filename with invalid UTF-8 is refused before writes', () => {
      const dir = app('case36')
      writeFileSync(
        Buffer.concat([
          Buffer.from(`${dir}/migrations/1000_`),
          Buffer.from([0xff]),
          Buffer.from('.sql'),
        ]),
        '-- domain\n',
      )
      refused(dir, /non-UTF-8 path/, '--modules', 'core')
      assert.equal(count(dir), 1)
      assert.ok(!existsSync(join(dir, manifestName)))
    })
  else suite.skip('36 SQL filename with invalid UTF-8 is refused before writes')
  suite.test('37 SQL filename containing newline is refused before writes', () => {
    const dir = app('case37')
    writeFileSync(join(dir, 'migrations/1000_domain\n.sql'), '-- domain\n')
    refused(dir, /SQL filename contains a newline/, '--modules', 'core')
    assert.equal(count(dir), 1)
    assert.ok(!existsSync(join(dir, manifestName)))
  })
  suite.test('38 shim resolves config and script outside the Kit root', () => {
    const dir = app('case38')
    const alias = join(tmp, 'absolute app alias')
    symlinkSync(dir, alias)
    const result = fixtures.invokeShim(alias, ['--modules', 'core', '--check'])
    assert.equal(result.code, 2, result.stdout)
    assert.match(result.stdout, /write migrations\/0001_kit_init\.sql/)
    assert.ok(!existsSync(join(dir, manifestName)))
  })
  suite.test('39 protected app names require exact policy prefix shape', () => {
    const zones = join(tmp, 'zones39.json')
    writeJson(zones, {
      protected_prefixes: [
        'apps/zeta/',
        'apps/not-owned',
        'packages/',
        'apps/zeta/nested/',
        'apps/alpha/',
      ],
    })
    assert.deepEqual(kitAppNames(zones), ['zeta', 'alpha'])
  })
  suite.test('40 invalid UTF-8 in protected app policy is refused', () => {
    const zones = join(tmp, 'zones40.json')
    writeFileSync(
      zones,
      Buffer.concat([
        Buffer.from('{"protected_prefixes":["apps/example'),
        Buffer.from([0xff]),
        Buffer.from('/"]}\n'),
      ]),
    )
    assert.throws(() => kitAppNames(zones), /invalid UTF-8 in zero-edit zones/)
  })
  suite.test('41 invalid UTF-8 in catalog override is refused before writes', () => {
    const dir = app('case41')
    const original = readFileSync(join(root, 'config/kit/kit-schema-modules.json'), 'utf8')
    const catalog = join(tmp, 'catalog41.json')
    writeFileSync(
      catalog,
      Buffer.concat([
        Buffer.from(original.replace(/}\s*$/, ',"note":"')),
        Buffer.from([0xff]),
        Buffer.from('"}\n'),
      ]),
    )
    const result = invoke(dir, ['--modules', 'core'], { catalog, real: true })
    assert.equal(result.code, 1, result.stdout)
    assert.match(result.stdout, /invalid catalog JSON/)
    assert.equal(count(dir), 0)
    assert.ok(!existsSync(join(dir, manifestName)))
  })
  const schemaScript = join(root, 'scripts/kit/kit-schema-sync.ts')
  const schemaFlags = createGateLaunch(root, import.meta.path).flags
  delete env.KIT_SCHEMA_CATALOG
  delete env.BUN_OPTIONS
  function rawInvocation(script: string, args: string[]) {
    const result = spawnSync('bash', ['-c', script, 'schema-raw-fixture', ...args], {
      cwd: tmp,
      env,
      encoding: 'utf8',
    })
    if (result.error) throw result.error
    return { code: result.status, output: result.stdout + result.stderr }
  }
  suite.test('relative app refuses ambiguous CDPATH before a Kit root fallback', () => {
    const target = 'apps/example-api'
    assert.ok(!existsSync(join(tmp, target)))
    assert.ok(existsSync(join(fixtureRoot, target)))
    for (const [operand, cdpath, diagnostic] of [
      [target, tmp, `ambiguous under CDPATH: ${target}; use ./${target} or an absolute path`],
      [`./${target}`, tmp, 'refuse kit app apps/example-api (applied SSoT)'],
      [target, '', 'refuse kit app apps/example-api (applied SSoT)'],
    ] as const) {
      const result = rawInvocation('export CDPATH=$1 KIT_SCHEMA_CATALOG=$2; shift 2; exec "$@"', [
        cdpath,
        preMoveCatalog,
        process.execPath,
        ...schemaFlags,
        join(fixtureRoot, 'scripts/kit/kit-schema-sync.ts'),
        '--app',
        operand,
        '--modules',
        'core',
        '--check',
      ])
      assert.equal(result.code, 1, result.output)
      assert.equal(result.output.trimEnd(), `kit-schema-sync: ${diagnostic}`)
    }
  })
  if (process.platform === 'linux')
    suite.test('42 invalid physical cwd never aliases its literal replacement neighbor', () => {
      const parent = app('case42')
      const literal = join(parent, '\uFFFD')
      const malformed = Buffer.concat([Buffer.from(`${parent}/`), Buffer.from([0xff])])
      const rawApp = Buffer.concat([malformed, Buffer.from('/product')])
      const rawMigrations = Buffer.concat([rawApp, Buffer.from('/migrations')])
      mkdirSync(rawMigrations, { recursive: true })
      const neighbor = join(literal, 'product')
      mkdirSync(join(neighbor, 'migrations'), { recursive: true })
      writeFileSync(join(neighbor, 'migrations/0040_domain.sql'), domain)
      const before = treeDigest(neighbor)
      for (const args of [['--check'], []]) {
        const result = rawInvocation(
          `parent=$1; shift; cd -- "$parent/"$'\\xff' || exit; unset PWD; exec "$@"`,
          [
            parent,
            process.execPath,
            ...schemaFlags,
            schemaScript,
            '--app',
            'product',
            '--modules',
            'core',
            ...args,
          ],
        )
        assert.equal(result.code, 1, result.output)
        assert.match(result.output, /non-UTF-8 path/)
        assert.deepEqual(treeDigest(neighbor), before)
        assert.deepEqual(readdirSync(rawApp), ['migrations'])
        assert.deepEqual(readdirSync(rawMigrations), [])
      }
    })
  else suite.skip('42 invalid physical cwd never aliases its literal replacement neighbor')
  if (process.platform === 'linux') {
    suite.test('42b relative schema sync refuses malformed logical and stale PWD', () => {
      const parent = app('case42b')
      const physical = join(parent, 'physical')
      mkdirSync(join(physical, 'working'), { recursive: true })
      const physicalApp = app('case42b/physical/product')
      const malformed = Buffer.concat([Buffer.from(`${parent}/`), Buffer.from([0xff])])
      const rawApp = Buffer.concat([malformed, Buffer.from('/product')])
      mkdirSync(rawApp, { recursive: true })
      symlinkSync(join(physical, 'working'), Buffer.concat([malformed, Buffer.from('/working')]))
      const before = treeDigest(physicalApp)
      const sync = (stale: string, target: string) =>
        rawInvocation(
          `parent=$1; stale=$2; shift 2
cd -L -- "$parent/"$'\\xff'/working || exit
if [[ "$stale" == yes ]]; then export PWD="$parent/"$'\\xff'/missing; fi
exec "$@"`,
          [
            parent,
            stale,
            process.execPath,
            ...schemaFlags,
            schemaScript,
            '--app',
            target,
            '--modules',
            'core',
          ],
        )
      for (const stale of ['no', 'yes']) {
        const result = sync(stale, '../product')
        assert.equal(result.code, 1, result.output)
        assert.match(result.output, /PWD.*UTF-8|UTF-8.*PWD/)
        assert.deepEqual(treeDigest(physicalApp), before)
        assert.deepEqual(readdirSync(rawApp), [])
      }
      const absolute = sync('no', physicalApp)
      assert.equal(absolute.code, 0, absolute.output)
      assert.ok(existsSync(join(physicalApp, manifestName)))
      assert.deepEqual(readdirSync(rawApp), [])
    })
  }
  suite.test('43 literal replacement character works in cwd, app argument and catalog path', () => {
    const cwd = app('case43-\uFFFD')
    const dir = app('case43-\uFFFD/product-\uFFFD')
    const catalog = 'catalog-\uFFFD.json'
    copyFileSync(join(root, 'config/kit/kit-schema-modules.json'), join(cwd, catalog))
    const result = invoke('product-\uFFFD', ['--modules', 'core', '--check'], {
      cwd,
      catalog,
      real: true,
    })
    assert.equal(result.code, 2, result.stdout)
    assert.match(result.stdout, /write migrations\/0001_kit_init\.sql/)
    const shim = fixtures.invokeShim(dir, ['--modules', 'core', '--check'])
    assert.equal(shim.code, 2, shim.stdout)
    assert.match(shim.stdout, /write migrations\/0001_kit_init\.sql/)
    assert.ok(!existsSync(join(dir, manifestName)))
  })
  suite.test(
    '44 invalid app and catalog argument bytes cannot alias literal replacement paths',
    () => {
      const dir = app('case44-\uFFFD')
      const catalog = join(tmp, 'catalog44-\uFFFD.json')
      copyFileSync(join(root, 'config/kit/kit-schema-modules.json'), catalog)
      const appPrefix = join(tmp, 'case44-')
      const command = [process.execPath, ...schemaFlags, schemaScript, '--modules', 'core']
      const invalidApp = rawInvocation(
        `prefix=$1; shift; unset KIT_SCHEMA_CATALOG; exec "$@" --app "$prefix"$'\\xff'`,
        [appPrefix, ...command],
      )
      assert.equal(invalidApp.code, 1, invalidApp.output)
      assert.match(invalidApp.output, /non-UTF-8.*--app/)
      const invalidCatalog = rawInvocation(
        `prefix=$1; dir=$2; shift 2; KIT_SCHEMA_CATALOG="$prefix"$'\\xff'.json exec "$@" --app "$dir"`,
        [join(tmp, 'catalog44-'), dir, ...command],
      )
      assert.equal(invalidCatalog.code, 1, invalidCatalog.output)
      assert.match(invalidCatalog.output, /non-UTF-8.*catalog/)
      assert.equal(count(dir), 0)
      assert.ok(!existsSync(join(dir, manifestName)))
    },
  )
  suite.test(
    '45 second append contention preserves competitor and manifest and permits rerun',
    () => {
      const preload = join(tmp, 'schema-contention.ts')
      const first = '0001_kit_init.sql'
      const second = '0002_kit_api_keys_prefix.sql'
      const competitor = '-- competing SQL\n'
      const replacement = '-- competitor replaced our first append\n'
      // Hand off at the CLI's second write announcement, after the first append
      // but before the second. No watcher or scheduler timing is involved.
      writeFileSync(
        preload,
        `
        import assert from 'node:assert/strict'
        import { readFileSync, renameSync, writeFileSync } from 'node:fs'
        const log = console.log.bind(console)
        console.log = (...args) => {
          if (args[0] === 'kit-schema-sync: write migrations/${second}') {
            assert.match(readFileSync('migrations/${first}', 'utf8'), /^-- kit-schema: init\\n/)
            if (process.env.SCHEMA_FIXTURE_REPLACE === 'yes') {
              writeFileSync('replacement.sql', ${JSON.stringify(replacement)}, { flag: 'wx' })
              renameSync('replacement.sql', 'migrations/${first}')
            }
            writeFileSync('migrations/${second}', ${JSON.stringify(competitor)}, { flag: 'wx' })
          }
          log(...args)
        }
      `,
      )
      function expectCollision(dir: string, replaced: boolean) {
        const result = spawnSync(
          process.execPath,
          [...schemaFlags, `--preload=${preload}`, schemaScript, '--app', dir, '--modules', 'core'],
          {
            cwd: dir,
            env: { ...env, SCHEMA_FIXTURE_REPLACE: replaced ? 'yes' : 'no' },
            encoding: 'utf8',
          },
        )
        if (result.error) throw result.error
        const output = result.stdout + result.stderr
        assert.equal(result.status, 1, output)
        assert.match(
          output,
          /refusing to overwrite existing migrations\/0002_kit_api_keys_prefix\.sql/,
        )
      }
      function expectNoPartialWrites(dir: string, replaced: boolean, existingManifest: boolean) {
        assert.deepEqual(
          readdirSync(join(dir, 'migrations')).sort(),
          replaced ? [first, second] : [second],
        )
        assert.deepEqual(
          readdirSync(dir).sort(),
          existingManifest ? [manifestName, 'migrations'] : ['migrations'],
        )
        if (replaced) {
          const replacedPath = join(dir, 'migrations', first)
          assert.equal(readFileSync(replacedPath, 'utf8'), replacement)
          rmSync(replacedPath)
        }
      }
      function checkContention(scenario: string) {
        const dir = app(`case45-${scenario}`)
        const existingManifest = scenario !== 'fresh'
        const replaced = scenario === 'replaced'
        if (existingManifest) {
          writeJson(join(dir, manifestName), { version: 1, modules: {}, sets: ['core'] })
        }
        const before = existingManifest ? bytes(dir) : undefined
        expectCollision(dir, replaced)
        const contested = join(dir, 'migrations', second)
        assert.equal(readFileSync(contested, 'utf8'), competitor)
        expectNoPartialWrites(dir, replaced, existingManifest)
        if (before) assert.deepEqual(bytes(dir), before)
        rmSync(contested)
        seed(dir, '--modules', 'core')
        assert.equal(count(dir), core.length)
        assert.equal(getManifest(dir).modules.api_keys_prefix?.productFile, `migrations/${second}`)
      }
      for (const scenario of ['fresh', 'recorded', 'replaced']) checkContention(scenario)
    },
  )
  suite.test('46 rollback preserves a replacement at the removal boundary', () => {
    const preload = join(tmp, 'schema-rollback-swap.ts')
    writeFileSync(
      preload,
      `
      import fs from 'node:fs'
      import { resolve } from 'node:path'
      const { linkSync, renameSync, writeFileSync } = fs
      const first = resolve('migrations/0001_kit_init.sql')
      const log = console.log.bind(console)
      console.log = (...args) => {
        if (args[0] === 'kit-schema-sync: write migrations/0002_kit_api_keys_prefix.sql') {
          writeFileSync('migrations/0002_kit_api_keys_prefix.sql', '-- collision\\n')
        }
        log(...args)
      }
      fs.renameSync = (from, to) => {
        if (from === first) {
          writeFileSync('replacement.sql', '-- foreign first\\n')
          renameSync('replacement.sql', first)
        }
        renameSync(from, to)
      }
      fs.linkSync = (from, to) => {
        if (from.includes('.kit-schema-rollback-') && process.env.SCHEMA_FIXTURE_OCCUPIED) {
          writeFileSync(to, '-- foreign second\\n', { flag: 'wx' })
        }
        linkSync(from, to)
      }
      `,
    )
    for (const occupied of [false, true]) {
      const dir = app(`case46-${occupied}`)
      const result = spawnSync(
        process.execPath,
        [...schemaFlags, `--preload=${preload}`, schemaScript, '--app', dir, '--modules', 'core'],
        {
          cwd: dir,
          env: { ...env, SCHEMA_FIXTURE_OCCUPIED: occupied ? 'yes' : '' },
          encoding: 'utf8',
        },
      )
      assert.ifError(result.error)
      const output = result.stdout + result.stderr
      assert.equal(result.status, 1, output)
      assert.match(
        output,
        /refusing to overwrite existing migrations\/0002_kit_api_keys_prefix\.sql/,
      )
      const migrations = join(dir, 'migrations')
      assert.equal(
        readFileSync(join(migrations, '0001_kit_init.sql'), 'utf8'),
        occupied ? '-- foreign second\n' : '-- foreign first\n',
      )
      const quarantine = readdirSync(migrations).filter((name) =>
        name.startsWith('.kit-schema-rollback-'),
      )
      assert.equal(quarantine.length, Number(occupied))
      if (occupied) {
        const retained = join(migrations, quarantine[0])
        assert.ok(output.includes(retained), output)
        assert.equal(readFileSync(retained, 'utf8'), '-- foreign first\n')
      }
      assert.ok(!existsSync(join(dir, manifestName)))
    }
  })

  suite.test('47 manifest publication preserves metadata changed after planning', () => {
    const dir = app('case47')
    const init = modules.find((module) => module.id === 'init')
    assert.ok(init)
    const sql = join(dir, 'migrations/0001_kit_init.sql')
    writeFileSync(sql, expectedSql(init.id, join(kitSql, init.file), `${sourceRoot}/${init.file}`))
    writeJson(join(dir, manifestName), {
      version: 1,
      modules: {
        init: {
          kitSha256: init.kitSha256,
          productFile: 'migrations/0001_kit_init.sql',
          note: 'old module note',
        },
      },
      sets: ['core'],
      comment: 'before',
    })
    const preload = join(tmp, 'schema-manifest-change.ts')
    writeFileSync(
      preload,
      `
      import { readFileSync, writeFileSync } from 'node:fs'
      const log = console.log.bind(console)
      console.log = (...args) => {
        if (args[0] === 'kit-schema-sync: write migrations/0002_kit_api_keys_prefix.sql') {
          const file = 'kit-schema-manifest.json'
          const manifest = JSON.parse(readFileSync(file, 'utf8'))
          manifest.comment = 'after planning'
          manifest.modules.init.note = 'updated module note'
          writeFileSync(file, JSON.stringify(manifest))
        }
        log(...args)
      }
      `,
    )
    const result = spawnSync(
      process.execPath,
      [...schemaFlags, `--preload=${preload}`, schemaScript, '--app', dir, '--modules', 'core'],
      { cwd: dir, env, encoding: 'utf8' },
    )
    assert.ifError(result.error)
    assert.equal(result.status, 0, result.stdout + result.stderr)
    const current = JSON.parse(bytes(dir).toString())
    assert.equal(current.comment, 'after planning')
    assert.equal(current.modules.init.note, 'updated module note')
    assert.equal(current.modules.init.productFile, 'migrations/0001_kit_init.sql')
  })
})
