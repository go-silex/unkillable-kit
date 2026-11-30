import assert from 'node:assert/strict'
import { copyFileSync, existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  editManifest,
  expectedSql,
  getManifest,
  growCatalog,
  manifestName,
  type SchemaFixtures,
  sqlNames,
  treeDigest,
  writeJson,
} from './kit-schema-self-test'
import type { SelfTestSuite } from './self-test'

export function testSchemaUpgrades(
  suite: SelfTestSuite,
  fx: SchemaFixtures,
  current: string,
  drifted: string,
) {
  const { app, copy, fixtureRoot, invoke, kitSql } = fx
  const count = (dir: string) => sqlNames(join(dir, 'migrations')).length
  const manifestCount = (dir: string) => Object.keys(getManifest(dir).modules).length
  const bytes = (dir: string) => readFileSync(join(dir, manifestName))
  const exists = (dir: string, name: string) => existsSync(join(dir, 'migrations', name))
  function sync(dir: string, args: string[] = [], catalog?: string) {
    const result = invoke(dir, args, { catalog })
    assert.equal(result.code, 0, result.stdout)
    return result
  }
  function refuses(dir: string, pattern: RegExp, args: string[] = [], catalog?: string) {
    const result = invoke(dir, args, { catalog })
    assert.equal(result.code, 1, result.stdout)
    assert.match(result.stdout, pattern)
    return result.stdout
  }

  const init = [
    'init',
    '0001_init.sql',
    'core',
    'CREATE TABLE kit_optin_core (id TEXT PRIMARY KEY);',
  ] as const
  const plans = [
    'plans',
    '0012_plans.sql',
    'flows',
    'CREATE TABLE kit_optin_plans (id TEXT PRIMARY KEY);',
  ] as const
  const flow = [
    'flows_x',
    '0099_x.sql',
    'flows',
    'CREATE TABLE kit_optin_extra (id TEXT PRIMARY KEY);',
  ] as const
  const rate = [
    'rate',
    '0010_rate.sql',
    'audit',
    'CREATE TABLE kit_optin_rate (id TEXT PRIMARY KEY);',
  ] as const
  const extra = [
    'audit_x',
    '0098_y.sql',
    'audit',
    'CREATE TABLE kit_optin_audit_x (id TEXT PRIMARY KEY);',
  ] as const
  const c18 = growCatalog(fixtureRoot, 'c18', [init, plans])
  const c18b = growCatalog(fixtureRoot, 'c18b', [init, plans, flow])
  const c20 = growCatalog(fixtureRoot, 'c20', [init, rate])
  const c20b = growCatalog(fixtureRoot, 'c20b', [init, rate, extra])

  suite.test('18 default appends 0003_kit_flows_x.sql', () => {
    const dir = app('case18')
    sync(dir, ['--modules', 'core,flows'], c18.catalog)
    assert.ok(exists(dir, '0001_kit_init.sql'))
    assert.ok(exists(dir, '0002_kit_plans.sql'))
    assert.equal(count(dir), 2)
    sync(dir, [], c18b.catalog)
    assert.ok(exists(dir, '0003_kit_flows_x.sql'))
    assert.ok(!exists(dir, '0004_kit_flows_x.sql'))
    assert.equal(count(dir), 3)
    const path = 'migrations/0003_kit_flows_x.sql'
    assert.equal(getManifest(dir).modules.flows_x?.productFile, path)
    assert.deepEqual(
      readFileSync(join(dir, path)),
      expectedSql('flows_x', join(c18b.source, flow[1]), `${c18b.sourceRoot}/${flow[1]}`),
    )
  })
  suite.test('18b default adopt names flows_x and writes 0', () => {
    const dir = app('case18b')
    sync(dir, ['--modules', 'core,flows'], c18.catalog)
    const before = count(dir)
    const result = refuses(dir, /adopt unmatched/, ['--adopt'], c18b.catalog)
    assert.match(result, /flows_x/)
    assert.equal(count(dir), before)
    assert.ok(!exists(dir, '0003_kit_flows_x.sql'))
  })
  suite.test('19 core-only manifest gets nothing from flows', () => {
    const dir = app('case19')
    const catalog = growCatalog(fixtureRoot, 'c19', [init, plans, flow])
    sync(dir, ['--modules', 'core'], catalog.catalog)
    assert.ok(exists(dir, '0001_kit_init.sql'))
    assert.ok(!exists(dir, '0002_kit_plans.sql'))
    assert.ok(!exists(dir, '0002_kit_flows_x.sql'))
    assert.equal(count(dir), 1)
    assert.equal(manifestCount(dir), 1)
    copyFileSync(join(catalog.source, plans[1]), join(dir, 'migrations/0009_stray.sql'))
    const before = count(dir)
    sync(dir, [], catalog.catalog)
    assert.equal(count(dir), before)
    assert.equal(manifestCount(dir), 1)
    assert.ok(!exists(dir, '0010_kit_flows_x.sql'))
    assert.ok(!exists(dir, '0010_kit_plans.sql'))
    assert.ok(exists(dir, '0009_stray.sql'))
  })
  suite.test('20 explicit --modules core names audit_x and writes 0', () => {
    const dir = app('case20')
    sync(dir, ['--modules', 'core,audit'], c20.catalog)
    const before = count(dir)
    assert.equal(before, 2)
    const result = refuses(dir, /catalog ids not in manifest/, ['--modules', 'core'], c20b.catalog)
    assert.match(result, /audit_x/)
    assert.equal(count(dir), before)
    assert.ok(!exists(dir, '0003_kit_audit_x.sql'))
  })
  suite.test('20b explicit omit of fully recorded set exits 0', () => {
    const dir = app('case20b')
    sync(dir, ['--modules', 'core,audit'], c20b.catalog)
    const before = count(dir)
    sync(dir, ['--modules', 'core'], c20b.catalog)
    assert.equal(count(dir), before)
  })
  suite.test('20c explicit --modules core,audit appends 0003_kit_audit_x.sql', () => {
    const dir = app('case20c')
    sync(dir, ['--modules', 'core,audit'], c20.catalog)
    sync(dir, ['--modules', 'core,audit'], c20b.catalog)
    assert.ok(exists(dir, '0003_kit_audit_x.sql'))
    assert.equal(count(dir), 3)
  })
  suite.test('21 --modules flows names pending core id init', () => {
    const dir = app('case21')
    const result = refuses(dir, /catalog ids not in manifest/, ['--modules', 'flows'], c18.catalog)
    assert.match(result, /init/)
    assert.equal(count(dir), 0)
  })
  const a22 = app('case22', 1, 15)
  const flow12 = join(a22, 'migrations/0012_flows_plans_runs.sql')
  const flow12Before = readFileSync(flow12)
  let hint = ''
  suite.test('22 adopt refusal prints a modules list and writes 0', () => {
    const before = count(a22)
    const result = refuses(a22, /run without --adopt: --modules/, ['--adopt'])
    hint = /run without --adopt: --modules ([^\n]+)/.exec(result)?.[1] ?? ''
    assert.match(hint, /flows/)
    assert.ok(!existsSync(join(a22, manifestName)))
    assert.equal(count(a22), before)
  })
  suite.test('22 printed command exits 0, keeps 0012, appends 0016, records flows', () => {
    sync(a22, ['--modules', hint])
    assert.ok(exists(a22, '0016_kit_flows_run_approvals.sql'))
    assert.ok(getManifest(a22).sets?.includes('flows'))
    assert.deepEqual(readFileSync(flow12), flow12Before)
  })
  suite.test('23 retired id kept and default exits 0', () => {
    const dir = app('case23')
    sync(dir, ['--modules', 'core,flows'], c18.catalog)
    writeFileSync(join(dir, 'migrations/0098_retired.sql'), '-- retired\n')
    editManifest(dir, (m) => {
      m.modules.retired_mod = {
        kitSha256: 'a'.repeat(64),
        productFile: 'migrations/0098_retired.sql',
      }
    })
    const c23 = growCatalog(fixtureRoot, 'c23', [
      init,
      plans,
      ['core_x', '0097_z.sql', 'core', 'CREATE TABLE kit_optin_core_x (id TEXT PRIMARY KEY);'],
    ])
    sync(dir, [], c23.catalog)
    assert.ok(exists(dir, '0099_kit_core_x.sql'))
    assert.ok(getManifest(dir).modules.retired_mod)
  })
  suite.test('24 second --modules all appends audit_x', () => {
    const dir = app('case24')
    sync(dir, ['--modules', 'all'], c20.catalog)
    sync(dir, ['--modules', 'all'], c20b.catalog)
    assert.ok(exists(dir, '0003_kit_audit_x.sql'))
    assert.equal(count(dir), 3)
  })
  const a25 = app('case25')
  sync(a25, ['--modules', 'core,flows'], c18.catalog)
  editManifest(a25, (m) => {
    m.sets = (m.sets ?? []).filter((set) => set !== 'flows')
  })
  const before25 = count(a25)
  suite.test('25 default honours sets opt-out', () => {
    sync(a25, [], c18b.catalog)
    assert.ok(!exists(a25, '0003_kit_flows_x.sql'))
    assert.equal(count(a25), before25)
  })
  suite.test('25 sets opt-out skips new flows id', () => {
    sync(a25, ['--modules', 'core'], c18b.catalog)
    assert.ok(!exists(a25, '0003_kit_flows_x.sql'))
    assert.equal(count(a25), before25)
  })
  suite.test('26 non-object modules exits 1', () => {
    const dir = app('case26')
    sync(dir, ['--modules', 'core'], c18.catalog)
    writeJson(join(dir, manifestName), { ...getManifest(dir), modules: [] })
    const before = count(dir)
    refuses(dir, /manifest modules must be an object/, [], c18.catalog)
    assert.equal(count(dir), before)
  })
  suite.test('27 header migrates flows into sets and appends flows_x', () => {
    const dir = app('case27')
    sync(dir, ['--modules', 'core,flows'], c18.catalog)
    editManifest(dir, (m) => {
      delete m.sets
      delete m.modules.plans
    })
    const before = count(dir)
    sync(dir, [], c18b.catalog)
    assert.ok(exists(dir, '0003_kit_flows_x.sql'))
    assert.ok(getManifest(dir).sets?.includes('flows'))
    assert.equal(count(dir), before + 1)
  })
  suite.test('28 no-sets raw flows file does not exit 0', () => {
    const dir = app('case28', 1, 8)
    sync(dir, ['--modules', 'core'])
    const file = '0012_flows_plans_runs.sql'
    copyFileSync(join(kitSql, file), join(dir, 'migrations', file))
    editManifest(dir, (m) => {
      delete m.sets
    })
    const before = count(dir)
    const result = refuses(dir, /run without --adopt: --modules/)
    assert.match(result, /flows/)
    assert.equal(count(dir), before)
    assert.ok(!exists(dir, '0016_kit_flows_run_approvals.sql'))
  })
  suite.test('29 headerless clone without adopt does not exit 0', () => {
    const dir = app('case29', 1, 15)
    const before = count(dir)
    refuses(dir, /flows/)
    assert.ok(!existsSync(join(dir, manifestName)))
    assert.equal(count(dir), before)
  })
  suite.test('30 deleted manifest on raw clone does not exit 0', () => {
    const dir = app('case30', 1, 15)
    writeJson(join(dir, manifestName), {
      version: 1,
      app: 'apps/foo-api',
      sets: ['core'],
      modules: {},
    })
    rmSync(join(dir, manifestName))
    const before = count(dir)
    const result = invoke(dir, [])
    assert.notEqual(result.code, 0, result.stdout)
    assert.ok(!existsSync(join(dir, manifestName)))
    assert.equal(count(dir), before)
  })
  suite.test('31 unknown set name exits 1', () => {
    const dir = app('case31')
    sync(dir, ['--modules', 'core,flows'], c18.catalog)
    editManifest(dir, (m) => {
      m.sets = ['core', 'flow']
    })
    const before = count(dir)
    refuses(dir, /manifest sets names unknown set: flow/, [], c18b.catalog)
    assert.equal(count(dir), before)
    assert.ok(!exists(dir, '0003_kit_flows_x.sql'))
  })
  suite.test('32 id migration appends flows_x and records flows', () => {
    const dir = app('case32')
    for (const file of [init[1], plans[1]])
      copyFileSync(join(c18.source, file), join(dir, 'migrations', file))
    sync(dir, ['--modules', 'core,flows'], c18.catalog)
    assert.ok(!exists(dir, '0001_kit_init.sql'))
    editManifest(dir, (m) => {
      delete m.sets
    })
    sync(dir, [], c18b.catalog)
    assert.ok(exists(dir, '0013_kit_flows_x.sql'))
    assert.ok(getManifest(dir).sets?.includes('flows'))
  })
  suite.test('33 rewrite keeps comment, note, and app', () => {
    const dir = app('case33')
    sync(dir, ['--modules', 'core'], c18.catalog)
    editManifest(dir, (m) => {
      m.$comment = 'keep-me'
      m.app = 'apps/foo-api'
      Object.assign(m.modules.init!, { note: 'keep-note' })
      delete m.sets
    })
    sync(dir, [], c18.catalog)
    const m = getManifest(dir)
    assert.equal(m.$comment, 'keep-me')
    assert.equal(m.app, 'apps/foo-api')
    assert.ok(m.modules.init && 'note' in m.modules.init && m.modules.init.note === 'keep-note')
    assert.ok(m.sets?.includes('core'))
  })

  const a34s = copy(current, 'case34-sets')
  editManifest(a34s, (m) => {
    delete m.sets
  })
  const a34sBefore = bytes(a34s)
  suite.test('34 manifest-only change exits 2 and names the sets, writes nothing', () => {
    const result = invoke(a34s, ['--check'])
    assert.equal(result.code, 2, result.stdout)
    assert.match(result.stdout, /record sets core/)
    assert.deepEqual(bytes(a34s), a34sBefore)
  })
  suite.test('34 dry-run names a manifest-only change and still exits 0', () => {
    const result = sync(a34s, ['--dry-run'])
    assert.match(result.stdout, /record sets core/)
    assert.deepEqual(bytes(a34s), a34sBefore)
  })
  suite.test('34 pending SQL exits 2, names every action the sync applies, writes nothing', () => {
    const dir = app('case34-writes', 1, 8)
    const applied = copy(dir, 'case34-writes-applied')
    const before = treeDigest(dir)
    const { stdout } = sync(applied)
    const actions = /^kit-schema-sync: (write|record) migrations\/.*$/gm
    const planned = invoke(dir, ['--check'])
    assert.ok(existsSync(join(applied, manifestName)))
    assert.equal(planned.code, 2, planned.stdout)
    const plan = planned.stdout.match(actions)
    assert.ok(plan?.length)
    assert.deepEqual(plan, stdout.match(actions))
    assert.match(planned.stdout, /record sets audit,core/)
    assert.ok(!existsSync(join(dir, manifestName)))
    assert.deepEqual(treeDigest(dir), before)
  })
  suite.test('34 new id in a recorded set exits 2 without a sets change', () => {
    const dir = app('case34-new-id')
    sync(dir, ['--modules', 'core,flows'], c18.catalog)
    const before = treeDigest(dir)
    const result = invoke(dir, ['--check'], { catalog: c18b.catalog })
    assert.equal(result.code, 2, result.stdout)
    assert.match(result.stdout, /write migrations\/0003_kit_flows_x\.sql/)
    assert.doesNotMatch(result.stdout, /record sets/)
    assert.deepEqual(treeDigest(dir), before)
  })
  suite.test('34 unrecorded file exits 2 without a sets change', () => {
    const dir = copy(current, 'case34-record')
    editManifest(dir, (m) => {
      delete m.modules.init
    })
    const before = treeDigest(dir)
    const result = invoke(dir, ['--check'])
    assert.equal(result.code, 2, result.stdout)
    assert.match(result.stdout, /record migrations\/0001_init\.sql/)
    assert.doesNotMatch(result.stdout, /record sets/)
    assert.deepEqual(treeDigest(dir), before)
  })
  suite.test('34 --check with --dry-run exits 1', () => {
    refuses(current, /exclusive/, ['--check', '--dry-run'])
  })
  suite.test('34 migrations as a file or dangling link exits 1 under --check', () => {
    const asFile = app('case34-file')
    const dangling = app('case34-dangling')
    rmSync(join(asFile, 'migrations'), { recursive: true })
    rmSync(join(dangling, 'migrations'), { recursive: true })
    writeFileSync(join(asFile, 'migrations'), 'x\n')
    symlinkSync(join(dangling, 'absent'), join(dangling, 'migrations'))
    refuses(asFile, /migrations is not a directory/, ['--check'])
    refuses(dangling, /migrations is not a directory/, ['--check'])
  })
  suite.test('34 current app exits 0', () => {
    const before = bytes(current)
    assert.match(sync(current, ['--check']).stdout, /check ok/)
    assert.deepEqual(bytes(current), before)
  })
  suite.test('34 refusal keeps exit 1 under --check', () => {
    refuses(drifted, /body drifted/, ['--check'])
  })
}
