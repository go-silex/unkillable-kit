import './lib/hermetic-git-preload'

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expectExit, gate, repo, suite, write } from './lib/quality-gate-fixture'

const CHECKER = 'check-migration-prefixes.ts'
const ZONES = 'config/kit/zero-edit-zones.json'
const KIT_REG = 'config/kit/migration-prefix-grandfathered.txt'
const APP = 'apps/acme-api'
const MIG = `${APP}/migrations`

suite('CP-MIGRATION-PREFIX', (tmp, test) => {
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
    test(name, () =>
      expectExit(gate(root, CHECKER, { MIGRATION_PREFIX_ROOT: root }), code, tag),
    )
  }

  const clean = tree('clean')
  plant(clean, '0001_init.sql', '0002_next.sql')
  check('unique prefixes → 0', clean, 0, /check-migration-prefixes: OK/)

  const dup = tree('dup')
  plant(dup, '1013_alpha.sql', '1013_beta.sql', '1014_ok.sql')
  check(
    'duplicate prefix → 1',
    dup,
    1,
    /duplicate migration prefix 1013:.*1013_alpha\.sql.*1013_beta\.sql/,
  )

  const padded = tree('padded')
  plant(padded, '0013_a.sql', '13_b.sql')
  check('same numeric value different padding → 1', padded, 1, /duplicate migration prefix 13/)

  const allowed = tree('allowed')
  plant(allowed, '1013_alpha.sql', '1013_beta.sql')
  write(
    join(allowed, KIT_REG),
    `${MIG}/1013_alpha.sql\n${MIG}/1013_beta.sql\n`,
  )
  check('grandfathered duplicate → 0', allowed, 0, /check-migration-prefixes: OK/)

  const partial = tree('partial')
  plant(partial, '1013_alpha.sql', '1013_beta.sql')
  write(join(partial, KIT_REG), `${MIG}/1013_alpha.sql\n`)
  check('partial grandfather → 1', partial, 1, /duplicate migration prefix 1013/)

  const stale = tree('stale')
  plant(stale, '0001_only.sql')
  write(join(stale, KIT_REG), `${MIG}/1013_alpha.sql\n`)
  check('stale grandfather → 1', stale, 1, /not a live duplicate-prefix member/)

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
