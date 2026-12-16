import './lib/hermetic-git-preload'

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expectExit, gate, repo, suite, write } from './lib/quality-gate-fixture'
import { compareMigrationNames, discoverAppJournals, journalSqlNames } from './lib/wrangler-d1'

const CHECKER = 'check-migration-prefixes.ts'
const ZONES = 'config/kit/zero-edit-zones.json'
const KIT_REG = 'config/kit/migration-prefix-grandfathered.txt'
const PRODUCT_REG = 'config/product/migration-prefix-grandfathered.txt'
const APP = 'apps/acme-api'
const MIG = `${APP}/migrations`
const PAIR = `1013 ${MIG}/1013_alpha.sql ${MIG}/1013_beta.sql`

suite('CP-MIGRATION-PREFIX', (tmp, test) => {
  test('journal discovery refuses an App directory that vanishes during discovery', () => {
    const root = join(tmp, 'vanished-apps')
    const apps = join(root, 'apps')
    mkdirSync(apps, { recursive: true })
    assert.ok(existsSync(apps))
    renameSync(apps, join(root, 'moved-apps'))
    assert.throws(
      () =>
        discoverAppJournals(
          root,
          {
            configs: () => [],
            excluded: new Set(),
            guard: undefined,
          },
          () => assert.fail('unexpected journal'),
          () => assert.fail('unexpected config error'),
        ),
      { code: 'ENOENT' },
    )
  })

  function tree(name: string): string {
    const root = repo(join(tmp, name), 'migration-prefixes')
    write(
      join(root, ZONES),
      JSON.stringify({
        version: 1,
        protected_prefixes: ['apps/example-api/'],
        omittable_apps: [],
      }),
    )
    write(join(root, 'apps/example-api/package.json'), '{"name":"example-api"}\n')
    write(join(root, `${APP}/package.json`), '{"name":"acme-api"}\n')
    write(
      join(root, `${APP}/wrangler.toml`),
      `name = "acme-api"\n[[d1_databases]]\nbinding = "DB"\nmigrations_dir = "migrations"\n`,
    )
    write(join(root, KIT_REG), '# empty\n')
    return root
  }

  function plant(root: string, ...names: string[]) {
    mkdirSync(join(root, MIG), { recursive: true })
    for (const name of names) writeFileSync(join(root, MIG, name), '-- ok\n')
  }

  function check(name: string, root: string, code: number, tag: RegExp) {
    test(name, () => expectExit(gate(root, CHECKER, { MIGRATION_PREFIX_ROOT: root }), code, tag))
  }

  function pair(name: string, register: string, text: string): string {
    const root = tree(name)
    plant(root, '1013_alpha.sql', '1013_beta.sql')
    write(join(root, register), text)
    return root
  }

  test('journal filenames follow Wrangler numeric and code-unit ordering', () => {
    const root = tree('order')
    const names = [
      '0001_kit.sql',
      '1072_legacy.sql',
      '10000_wide.sql',
      '202612161030_feature_a.sql',
      '202612161031_feature_b.sql',
    ]
    plant(root, ...names)
    assert.deepEqual([...names].reverse().sort(compareMigrationNames), names)
    assert.deepEqual(journalSqlNames(join(root, MIG)), names)
    assert.deepEqual(
      ['z.sql', '10b.sql', '10a_foo.sql', '010_bar.sql', 'a.sql'].sort(compareMigrationNames),
      ['010_bar.sql', '10a_foo.sql', '10b.sql', 'a.sql', 'z.sql'],
    )
  })

  const timestamps = tree('timestamps')
  plant(
    timestamps,
    '0001_init.sql',
    '1072_legacy.sql',
    '202612161030_a.sql',
    '20261216103100_b.sql',
  )
  check(
    'legacy and 12/14-digit timestamps have unique prefixes',
    timestamps,
    0,
    /check-migration-prefixes: OK/,
  )

  const timestampDup = tree('timestamp-dup')
  plant(timestampDup, '202612161030_a.sql', '202612161030_b.sql')
  check(
    'duplicate timestamp recommends a unique UTC prefix',
    timestampDup,
    1,
    /duplicate migration prefix 202612161030:.*unique UTC timestamp prefix YYYYMMDDHHMM_/,
  )

  const clean = tree('clean')
  plant(clean, '0001_init.sql', '0002_next.sql')
  check('unique prefixes → 0', clean, 0, /check-migration-prefixes: OK/)

  // No product register: fail, and print the exact line that grandfathers the applied pair.
  const dup = tree('dup')
  plant(dup, '1013_alpha.sql', '1013_beta.sql', '1014_ok.sql')
  check(
    'unlisted duplicate → 1 with the register line to add',
    dup,
    1,
    new RegExp(`add this line to ${PRODUCT_REG}:\\n\\s+${PAIR}\\n`),
  )

  const padded = tree('padded')
  plant(padded, '0013_a.sql', '13_b.sql')
  check('same numeric value different padding → 1', padded, 1, /duplicate migration prefix 13/)

  check(
    'listed group → 0',
    pair('allowed', PRODUCT_REG, `# applied before the gate\n${PAIR}\n`),
    0,
    /check-migration-prefixes: OK/,
  )

  test('copied line for a configured journal outside apps passes', () => {
    const root = tree('outside-apps')
    const dir = 'config/product/d1-migrations'
    write(
      join(root, `${APP}/wrangler.toml`),
      `name = "acme-api"\n[[d1_databases]]\nbinding = "DB"\nmigrations_dir = "../../${dir}"\n`,
    )
    write(join(root, `${dir}/1013_alpha.sql`), '-- ok\n')
    write(join(root, `${dir}/1013_beta.sql`), '-- ok\n')
    const result = gate(root, CHECKER, { MIGRATION_PREFIX_ROOT: root })
    expectExit(result, 1, /duplicate migration prefix 1013/)
    const line = result.output.match(
      /add this line to config\/product\/migration-prefix-grandfathered\.txt:\n\s+([^\n]+)/,
    )?.[1]
    assert.ok(line)
    write(join(root, PRODUCT_REG), `${line}\n`)
    expectExit(
      gate(root, CHECKER, { MIGRATION_PREFIX_ROOT: root }),
      0,
      /check-migration-prefixes: OK/,
    )
    write(join(root, PRODUCT_REG), '')
    write(join(root, KIT_REG), `${line}\n`)
    expectExit(
      gate(root, CHECKER, { MIGRATION_PREFIX_ROOT: root }),
      1,
      /belongs in config\/product\//,
    )
    write(join(root, KIT_REG), '')
    write(join(root, PRODUCT_REG), `${line}\n`)
    write(join(root, `${dir}/1013_gamma.sql`), '-- ok\n')
    expectExit(gate(root, CHECKER, { MIGRATION_PREFIX_ROOT: root }), 1, /accepts only/)
  })

  test('copied line handles filenames with spaces and comment characters', () => {
    const root = tree('special-names')
    plant(root, '1013_a space.sql', '1013_b#name.sql')
    const result = gate(root, CHECKER, { MIGRATION_PREFIX_ROOT: root })
    expectExit(result, 1, /duplicate migration prefix 1013/)
    const line = result.output.match(
      /add this line to config\/product\/migration-prefix-grandfathered\.txt:\n\s+([^\n]+)/,
    )?.[1]
    assert.ok(line)
    write(join(root, PRODUCT_REG), `${line}\n`)
    expectExit(
      gate(root, CHECKER, { MIGRATION_PREFIX_ROOT: root }),
      0,
      /check-migration-prefixes: OK/,
    )
  })

  test('a journal not discovered from configuration is rejected', () => {
    const root = tree('undiscovered')
    const dir = 'config/product/unconfigured'
    write(join(root, `${dir}/1013_alpha.sql`), '-- ok\n')
    write(join(root, `${dir}/1013_beta.sql`), '-- ok\n')
    write(join(root, PRODUCT_REG), `1013 ${dir}/1013_alpha.sql ${dir}/1013_beta.sql\n`)
    expectExit(gate(root, CHECKER, { MIGRATION_PREFIX_ROOT: root }), 1, /no live duplicate group/)
  })

  const extra = pair('extra', PRODUCT_REG, `${PAIR}\n`)
  plant(extra, '1013_gamma.sql')
  check('new file on a listed prefix → 1', extra, 1, /accepts only .*1013_beta\.sql; give the new/)

  check(
    'one path per line (old grammar) → 1',
    pair('per-file', PRODUCT_REG, `${MIG}/1013_alpha.sql\n${MIG}/1013_beta.sql\n`),
    1,
    /expected '<prefix> <file> <file>…'/,
  )

  check(
    'trailing token → 1',
    pair('junk', PRODUCT_REG, `${PAIR} deadbeef\n`),
    1,
    /deadbeef is not a repo-relative/,
  )

  check(
    'product journal in the kit register → 1',
    pair('owner', KIT_REG, `${PAIR}\n`),
    1,
    /apps\/acme-api\/migrations is listed in config\/kit\/.*belongs in config\/product\//,
  )

  const stale = tree('stale')
  plant(stale, '0001_only.sql')
  write(join(stale, PRODUCT_REG), `${PAIR}\n`)
  check('stale row → 1', stale, 1, /no live duplicate group/)

  test('planted duplicate fails; unique tree passes', () => {
    const boom = tree('boom')
    plant(boom, '1000_a.sql', '1000_b.sql')
    expectExit(
      gate(boom, CHECKER, { MIGRATION_PREFIX_ROOT: boom }),
      1,
      /duplicate migration prefix 1000/,
    )
    const ok = tree('ok-again')
    plant(ok, '1000_a.sql', '1001_b.sql')
    expectExit(gate(ok, CHECKER, { MIGRATION_PREFIX_ROOT: ok }), 0, /OK/)
  })
})
