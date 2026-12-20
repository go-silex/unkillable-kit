import './lib/hermetic-git-preload'

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  copyFileSync,
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { hermeticGitEnv } from './lib/hermetic-git'
import { declareOmission } from './lib/omission-fixture.ts'
import { chomp, createSuite, run, tempDir } from './lib/self-test'

// The old Worker serves the migrated schema until deploy finishes. A removal
// must be a contract step after the release stopped using what it removes.
const kitRoot = resolve(import.meta.dir, '../..')
const check = join(kitRoot, 'scripts/kit/check-migrations-contract.ts')
const config = join(kitRoot, 'config/kit/bunfig.gates.toml')
// Literal kitRoot paths: select-tooling bounds which live inputs this suite reads.
const realCatalog = join(kitRoot, 'config/kit/kit-schema-modules.json')
const realRegister = join(kitRoot, 'config/kit/migrations-contract-grandfathered.txt')
const realSource = join(kitRoot, 'packages/db/kit-schema')
assert.ok(statSync(check).isFile(), `missing ${check}`)
const env = hermeticGitEnv()
const tmp = tempDir('migrations-contract.')
const suite = createSuite('migrations contract self-test')
const M = 'apps/example-api/migrations'
const S = 'packages/db/kit-schema'
const CATALOG = 'config/kit/kit-schema-modules.json'
const REGISTER = 'config/kit/migrations-contract-grandfathered.txt'
const ZONES = 'config/kit/zero-edit-zones.json'
const STARTER = 'apps/starter-api'
const UNKNOWN_SHA = '0123456789abcdef0123456789abcdef01234567'

function sha256(path: string) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function git(tree: string, ...args: string[]) {
  const result = run(
    'git',
    [
      '-C',
      tree,
      '-c',
      'user.email=kit@example.com',
      '-c',
      'user.name=Kit Fixture',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    { env },
  )
  assert.equal(result.code, 0, result.stderr)
  return chomp(result.stdout)
}

function commit(tree: string, ...args: string[]) {
  git(tree, 'add', '-A')
  git(tree, 'commit', '-q', ...args)
}

function plant(tree: string, path: string, body: string) {
  const file = join(tree, path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${body}\n`)
}

/** A Kit module as the Kit ships one: source bytes, a byte-identical journal copy, a catalog entry. */
function kitModule(tree: string, id: string, file: string, sql: string) {
  plant(tree, `${S}/${file}`, sql)
  plant(tree, `${M}/${file}`, sql)
  const path = join(tree, CATALOG)
  const modules: { id: string }[] = existsSync(path)
    ? JSON.parse(readFileSync(path, 'utf8')).modules
    : []
  const kitSha256 = sha256(join(tree, S, file))
  const entry = { id, file, set: 'core', kitSha256 }
  plant(
    tree,
    CATALOG,
    JSON.stringify({ version: 1, source_root: S, modules: [...modules, entry] }, null, 2),
  )
}

function initRepo(tree: string) {
  const init = run('git', ['init', '-q', '-b', 'main', tree], { env })
  assert.equal(init.code, 0, init.stderr)
  commit(tree, '-m', 'base')
}

// D9's source-only fixtures: a Product without example-api declares a partition of its own (D5).
function omitExampleApi(tree: string) {
  declareOmission(tree, git(tree, 'rev-parse', 'HEAD'), ['example-api'])
  plant(tree, 'apps/product-api/package.json', '{"name":"product-api"}\n')
  plant(tree, 'config/product/coverage-partitions.txt', 'apps/product-api 2\n')
  commit(tree, '-m', 'Product without example-api')
}

// A released example-api base with notes(id PK, body, email UNIQUE) and v_notes, as Kit module init.
function newTree(name: string, omittable = ['starter-api']) {
  const tree = join(tmp, name)
  plant(
    tree,
    'apps/example-api/wrangler.toml',
    'name = "example-api"\n[[d1_databases]]\nbinding = "DB"',
  )
  kitModule(
    tree,
    'init',
    '0001_init.sql',
    `CREATE TABLE "notes" ("id" text PRIMARY KEY, "body" text, "email" text UNIQUE);
CREATE VIEW "v_notes" AS SELECT "id" FROM "notes";`,
  )
  writeFileSync(join(tree, REGISTER), '')
  seedRoster(tree, omittable)
  initRepo(tree)
  return tree
}

function seedRoster(tree: string, omittable: string[]) {
  const names = ['example-api', 'starter-api']
  plant(tree, 'package.json', '{"workspaces":["apps/*"]}')
  plant(
    tree,
    ZONES,
    JSON.stringify({
      version: 1,
      protected_prefixes: names.map((name) => `apps/${name}/`),
      omittable_apps: omittable,
    }),
  )
  for (const name of names) plant(tree, `apps/${name}/package.json`, JSON.stringify({ name }))
}

/** The Kit's own catalog, source and register: what a Product inherits. */
function realKitTree(name: string) {
  const tree = join(tmp, name)
  cpSync(realCatalog, join(tree, CATALOG))
  cpSync(realRegister, join(tree, REGISTER))
  cpSync(realSource, join(tree, S), { recursive: true, verbatimSymlinks: true })
  return tree
}

function markedDrop(sha: string) {
  return `-- kit:contract released=${sha}
DROP VIEW "v_notes";
DROP TABLE "notes";`
}

function expect(name: string, want: number, tree: string, marker = '') {
  suite.test(name, () => {
    const { code, stdout } = run(process.execPath, ['--no-env-file', `--config=${config}`, check], {
      env: { ...env, MIGRATIONS_CONTRACT_ROOT: tree },
      mergeOutput: true,
    })
    assert.equal(code, want, stdout)
    assert.ok(!marker || stdout.includes(marker), `expected ${marker}\n${stdout}`)
  })
}

function caseSql(name: string, want: number, sql: string, marker = '') {
  const tree = newTree(name)
  plant(tree, `${M}/0002_change.sql`, sql)
  expect(name, want, tree, marker)
}

function headedCopy(id: string, sourcePath: string, source: string) {
  return `-- kit-schema: ${id}
-- kit-sha256: ${sha256(source)}
-- kit-source: ${sourcePath}
-- Do not edit this file. Kit changes ship as a new module id.

${readFileSync(source, 'utf8')}`
}

function pin(tree: string, register: string, path: string, append = false) {
  const write = append ? appendFileSync : writeFileSync
  write(
    join(tree, `config/${register}/migrations-contract-grandfathered.txt`),
    `${path} ${sha256(join(tree, path))}\n`,
  )
}

function journalEntries(tree: string) {
  const app = 'apps/product-entry-api'
  const sql = `${app}/migrations/0001.sql`
  plant(tree, `${app}/wrangler.toml`, 'd1_databases = [{ binding = "DB" }]')
  plant(tree, `${app}/retained.sql`, 'CREATE TABLE retained (id text);')
  mkdirSync(join(tree, app, 'migrations'))
  symlinkSync('../retained.sql', join(tree, sql))
  expect('a migration entry linked to retained SQL is replayed', 0, tree, 'OK (3 migration(s)')

  plant(tree, `${STARTER}/dist/migrations/0001.sql`, 'CREATE TABLE omitted (id text);')
  rmSync(join(tree, sql))
  symlinkSync('../../starter-api/dist/migrations/0001.sql', join(tree, sql))
  expect(
    'a retained journal cannot read SQL linked into an omitted App',
    1,
    tree,
    `refuses a migration journal under omitted Kit App starter-api: ${join(tree, sql)}`,
  )
  const leftover = join(tree, STARTER, 'dist/migrations/0001.sql')
  rmSync(leftover)
  symlinkSync(join(tree, app, 'retained.sql'), leftover)
  expect(
    'a retained journal cannot reach retained SQL through an omitted App',
    1,
    tree,
    `refuses a migration journal under omitted Kit App starter-api: ${join(tree, sql)}`,
  )
  rmSync(leftover)
  rmSync(join(tree, app), { recursive: true })
}

function configLinks(tree: string) {
  const app = 'apps/product-config-api'
  const config = `${app}/wrangler.toml`
  plant(tree, `${app}/retained.toml`, 'd1_databases = [{ migrations_dir = "db" }]')
  plant(tree, `${app}/db/0001.sql`, 'CREATE TABLE retained (id text);')
  symlinkSync('retained.toml', join(tree, config))
  expect('a Wrangler config linked to a retained file is judged', 0, tree, 'OK (3 migration(s)')

  const leftover = `${STARTER}/dist/wrangler.toml`
  plant(tree, leftover, 'd1_databases = [{ migrations_dir = "db" }]')
  rmSync(join(tree, config))
  symlinkSync(join(tree, leftover), join(tree, config))
  expect(
    'a Wrangler config cannot link into an omitted App',
    1,
    tree,
    `refuses a migration journal under omitted Kit App starter-api: ${join(tree, config)}`,
  )
  rmSync(join(tree, app), { recursive: true })
}

function mixedOmission() {
  const tree = newTree('mixed-omission')
  const journal = `${STARTER}/migrations`
  const omittedSql = `${journal}/0001_broken.sql`
  plant(tree, omittedSql, 'not SQL')
  plant(tree, `${STARTER}/wrangler.toml`, 'd1_databases = [{ binding = "DB" }]')
  plant(tree, '.gitignore', 'dist/')
  commit(tree, '-m', 'Kit with starter journal')
  declareOmission(tree, git(tree, 'rev-parse', 'HEAD'), ['starter-api'])
  commit(tree, '-m', 'Product omits starter')

  // Ignored output can stay after omission, but it cannot supply a config or journal.
  const ignoredJournal = `${journal}/dist`
  plant(tree, `${ignoredJournal}/wrangler.toml`, 'd1_databases = [{ migrations_dir = "." }]')
  plant(tree, `${ignoredJournal}/0001_broken.sql`, 'not SQL')
  expect(
    'omitted journal is not judged; carried and source chains remain',
    0,
    tree,
    'OK (2 migration(s)',
  )
  expect(
    'journal discovery logs the omitted Kit App',
    0,
    tree,
    'migrations-contract:check: skipped journal discovery for omitted Kit App starter-api',
  )

  const kitDrop = `${M}/0002_drop.sql`
  plant(tree, kitDrop, 'DROP TABLE "notes";')
  expect('carried Kit journal still refuses unmarked removals', 1, tree, kitDrop)
  rmSync(join(tree, kitDrop))
  journalEntries(tree)
  configLinks(tree)
  for (const [file, dir] of [
    ['configs/wrangler.toml', `../${STARTER}/migrations`],
    ['config/product/wrangler.toml', `../../${STARTER}/dist/migrations`],
  ]) {
    plant(tree, `${STARTER}/dist/migrations/0001.sql`, 'not SQL')
    plant(tree, file, `d1_databases = [{ migrations_dir = "${dir}" }]`)
    expect(
      `non-App config ${file} cannot name an omitted journal`,
      1,
      tree,
      `${file}: refuses a migration journal under omitted Kit App starter-api`,
    )
    rmSync(join(tree, file))
  }
  const product = 'apps/product-api'
  const configPath = `${product}/wrangler.toml`
  plant(tree, configPath, 'd1_databases = [')
  expect('Product Wrangler config is still parsed with an omission', 1, tree, 'unparseable')
  plant(tree, configPath, 'd1_databases = [{ migrations_dir = "../starter-api/missing" }]')
  const targetError = 'refuses a migration journal under omitted Kit App starter-api'
  expect('Product config cannot name an omitted journal', 1, tree, `${configPath}: ${targetError}`)
  symlinkSync(`../starter-api/migrations/dist`, join(tree, product, 'alias'))
  plant(tree, configPath, 'd1_databases = [{ migrations_dir = "alias" }]')
  expect('Product config cannot alias an omitted journal', 1, tree, `${configPath}: ${targetError}`)
  symlinkSync('../example-api/migrations', join(tree, product, 'detour'))
  plant(tree, configPath, 'd1_databases = [{ migrations_dir = "detour/../alias" }]')
  expect(
    'normalizing the config path cannot enter an omitted journal',
    1,
    tree,
    `${configPath}: ${targetError}`,
  )
  rmSync(join(tree, configPath))
  renameSync(join(tree, product, 'alias'), join(tree, product, 'migrations'))
  expect(
    'legacy journal cannot alias an omitted journal',
    1,
    tree,
    `${product}/migrations: ${targetError}`,
  )
  rmSync(join(tree, product, 'migrations'))

  const register = 'config/product/migrations-contract-grandfathered.txt'
  plant(tree, register, `${omittedSql} ${'a'.repeat(64)}`)
  expect(
    'omitted App still belongs to the Kit register',
    1,
    tree,
    `${omittedSql} is a kit app path`,
  )
}

function fixtures() {
  console.log('== migrations contract self-test ==')
  const mixed = newTree('mixed-width-order')
  plant(mixed, 'apps/product-api/migrations/1072_create.sql', 'CREATE TABLE widget (id text);')
  plant(
    mixed,
    'apps/product-api/migrations/10000_alter.sql',
    'ALTER TABLE widget ADD COLUMN name text;',
  )
  plant(
    mixed,
    'apps/product-api/migrations/202612161030_add_col.sql',
    'ALTER TABLE widget ADD COLUMN description text;',
  )
  expect('mixed-width Product migrations replay in numeric order', 0, mixed, 'OK (5 migration(s)')
  caseSql(
    'additive-only migration passes',
    0,
    `ALTER TABLE "notes" ADD COLUMN "title" text;
CREATE INDEX "notes_title" ON "notes" ("title");`,
  )
  caseSql('DROP TABLE fails', 1, 'DROP TABLE IF EXISTS "notes";', 'table notes is gone')
  caseSql(
    'DROP COLUMN fails',
    1,
    'ALTER TABLE `notes` DROP COLUMN `body`;',
    'column notes.body is gone',
  )
  caseSql(
    'RENAME COLUMN fails',
    1,
    'ALTER TABLE notes RENAME COLUMN body TO text;',
    'column notes.body is gone',
  )
  caseSql(
    'renaming a live table fails',
    1,
    'ALTER TABLE "notes" RENAME TO "memos";',
    'table notes is gone',
  )
  caseSql('DROP VIEW fails', 1, 'DROP VIEW "v_notes";', 'view v_notes is gone')
  caseSql(
    'dropping a UNIQUE constraint (rebuild) fails',
    1,
    `CREATE TABLE "n2" ("id" text PRIMARY KEY, "body" text, "email" text);
INSERT INTO "n2" SELECT * FROM "notes";
DROP VIEW "v_notes";
DROP TABLE "notes";
ALTER TABLE "n2" RENAME TO "notes";
CREATE VIEW "v_notes" AS SELECT "id" FROM "notes";`,
    'UNIQUE(email) on notes is gone',
  )
  caseSql(
    'SQLite table rebuild fails',
    1,
    `CREATE TABLE "notes_new" ("id" text PRIMARY KEY, "body" text NOT NULL, "email" text UNIQUE);
INSERT INTO "notes_new" SELECT * FROM "notes";
DROP VIEW "v_notes";
DROP TABLE "notes";
ALTER TABLE "notes_new" RENAME TO "notes";
CREATE VIEW "v_notes" AS SELECT "id" FROM "notes";`,
    'table notes was rebuilt',
  )
  caseSql(
    'a table created and dropped in the same migration passes',
    0,
    `CREATE TABLE "__guard" ("x" integer);
INSERT INTO "__guard" VALUES (1);
DROP TABLE "__guard";
ALTER TABLE "notes" ADD COLUMN "flag" integer;`,
  )
  caseSql(
    'destructive DDL inside comments passes',
    0,
    `-- To undo: ALTER TABLE "notes" DROP COLUMN "title";
/* DROP TABLE "notes"; */
ALTER TABLE "notes" ADD COLUMN "title" text;`,
  )
  caseSql(
    'a destructive statement after a comment line fails',
    1,
    `-- retire the legacy column
ALTER TABLE "notes" DROP COLUMN "body";`,
    'column notes.body is gone',
  )

  // Shapes that fooled the text-matching version: measured, they are all destructive.
  caseSql(
    'CREATE IF NOT EXISTS then DROP of a live table fails',
    1,
    `CREATE TABLE IF NOT EXISTS notes (x);
DROP VIEW v_notes;
DROP TABLE notes;`,
    'table notes is gone',
  )
  caseSql(
    'a TEMP shadow does not hide dropping the live table',
    1,
    `CREATE TEMP TABLE notes (a);
DROP TABLE notes;
DROP VIEW v_notes;
DROP TABLE notes;`,
    'table notes is gone',
  )
  caseSql(
    'schema-qualified, single-quoted and unspaced names are caught',
    1,
    `DROP VIEW "main"."v_notes";
ALTER TABLE'notes'DROP COLUMN"body";`,
    'column notes.body is gone',
  )
  caseSql(
    'string literals with -- or ; do not hide a DROP',
    1,
    `CREATE TABLE "log" ("m" text);
INSERT INTO "log" VALUES ('a--b; CREATE TABLE notes (x)');
DROP VIEW "v_notes";
DROP TABLE "notes";`,
    'table notes is gone',
  )
  let tree = newTree('unique-index')
  plant(tree, `${M}/0002_idx.sql`, 'CREATE UNIQUE INDEX "notes_body_u" ON "notes" ("body");')
  commit(tree, '-m', 'idx')
  plant(tree, `${M}/0003_drop_idx.sql`, 'DROP INDEX "notes_body_u";')
  expect('dropping a UNIQUE index fails', 1, tree, 'UNIQUE(body) on notes is gone')
  caseSql(
    'a migration SQLite cannot apply fails closed',
    1,
    'ALTER TABLE "missing" ADD COLUMN "x" text;',
    'cannot be applied',
  )
  // Each file runs in one transaction, as D1 applies it: a runtime error mid-file is not swallowed.
  caseSql(
    'a runtime error before the last statement fails closed',
    1,
    `INSERT INTO "notes" VALUES ('1', 'a', 'x');
INSERT INTO "notes" VALUES ('2', 'b', 'x');
ALTER TABLE "notes" ADD COLUMN "title" text;`,
    'cannot be applied',
  )
  tree = newTree('fk-defer')
  plant(
    tree,
    `${M}/0002_fk.sql`,
    `CREATE TABLE "parent" ("id" integer PRIMARY KEY, "n" text);
CREATE TABLE "child" ("id" integer PRIMARY KEY, "pid" integer REFERENCES "parent" ("id"));`,
  )
  plant(
    tree,
    `${M}/0003_drop.sql`,
    `PRAGMA defer_foreign_keys = ON;
INSERT INTO "parent" VALUES (1, NULL);
INSERT INTO "child" VALUES (1, 1);
DROP TABLE "parent";
PRAGMA defer_foreign_keys = OFF;`,
  )
  expect('a deferred-FK DROP TABLE is measured, not swallowed', 1, tree, 'table parent is gone')
  plant(
    tree,
    `${M}/0003_drop.sql`,
    `INSERT INTO "parent" VALUES (1, NULL);
INSERT INTO "child" VALUES (1, 1);
PRAGMA defer_foreign_keys = true;
CREATE TABLE "parent_new" ("id" integer PRIMARY KEY, "n" text NOT NULL DEFAULT '');
INSERT INTO "parent_new" SELECT "id", coalesce("n", '') FROM "parent";
DROP TABLE "parent";
ALTER TABLE "parent_new" RENAME TO "parent";
PRAGMA defer_foreign_keys = false;`,
  )
  expect(
    'the D1-documented rebuild with a seeded child applies and is judged a rebuild',
    1,
    tree,
    'table parent was rebuilt',
  )
  caseSql(
    'narrowing a view fails',
    1,
    `DROP VIEW "v_notes";
CREATE VIEW "v_notes" AS SELECT "body" FROM "notes";`,
    'column v_notes.id is gone',
  )
  caseSql(
    'a column dropped and re-added with another type fails',
    1,
    `ALTER TABLE "notes" DROP COLUMN "body";
ALTER TABLE "notes" ADD COLUMN "body" integer;`,
    'column notes.body changed',
  )
  tree = newTree('d1-prefixed')
  plant(tree, `${M}/0002_d1.sql`, 'CREATE TABLE "d1_sessions" ("id" text);')
  plant(tree, `${M}/0003_drop.sql`, 'DROP TABLE "d1_sessions";')
  expect('dropping a user table named d1_* fails', 1, tree, 'table d1_sessions is gone')
  tree = newTree('nested-config')
  plant(
    tree,
    'apps/acme-api/cron/wrangler.toml',
    'name = "acme-cron"\n[[d1_databases]]\nbinding = "DB"',
  )
  plant(tree, 'apps/acme-api/cron/migrations/0001_init.sql', 'CREATE TABLE "jobs" ("id" text);')
  plant(tree, 'apps/acme-api/cron/migrations/0002_drop.sql', 'DROP TABLE "jobs";')
  expect(
    "a nested wrangler config's migrations are checked",
    1,
    tree,
    'apps/acme-api/cron/migrations/0002_drop.sql',
  )

  // The contract marker: released=<commit> deployed before this migration existed.
  tree = newTree('marked')
  let base = git(tree, 'rev-parse', 'HEAD')
  git(tree, 'update-ref', 'refs/remotes/origin/deploy/main', base)
  plant(
    tree,
    `${M}/0002_drop.sql`,
    `-- kit:contract released=${base}
DROP VIEW "v_notes";
DROP TABLE "notes";`,
  )
  expect('destructive migration marked with a deployed release passes', 0, tree)

  plant(
    tree,
    `${M}/0002_drop.sql`,
    `-- kit:contract released=<ref>
DROP VIEW "v_notes";
DROP TABLE "notes";`,
  )
  expect('a placeholder released= fails', 1, tree, 'not a full 40-hex commit sha')

  plant(
    tree,
    `${M}/0002_drop.sql`,
    `-- kit:contract released=HEAD~1
DROP VIEW "v_notes";
DROP TABLE "notes";`,
  )
  expect('a moving ref as released= fails', 1, tree, 'not a full 40-hex commit sha')

  plant(
    tree,
    `${M}/0002_drop.sql`,
    `-- kit:contract released=0123456789abcdef0123456789abcdef01234567
DROP VIEW "v_notes";
DROP TABLE "notes";`,
  )
  expect('an unknown released= fails', 1, tree, 'does not resolve')

  plant(
    tree,
    `${M}/0002_drop.sql`,
    `-- kit:contract
ALTER TABLE "notes" ADD COLUMN "title" text;`,
  )
  expect('a marker without released= fails even on an additive file', 1, tree, 'needs released=')

  plant(
    tree,
    `${M}/0002_drop.sql`,
    `-- kit:contract released=${base}
DROP VIEW "v_notes";
DROP TABLE "notes";`,
  )
  commit(tree, '-m', 'same-push')
  const head = git(tree, 'rev-parse', 'HEAD')
  plant(tree, `${M}/0002_drop.sql`, markedDrop(head))
  expect('released= naming the commit that adds the migration fails', 1, tree, 'already contains')

  tree = newTree('not-deployed')
  base = git(tree, 'rev-parse', 'HEAD')
  git(tree, 'update-ref', 'refs/remotes/origin/deploy/main', base)
  plant(tree, 'other.txt', 'x')
  commit(tree, '-m', 'undeployed')
  const undeployed = git(tree, 'rev-parse', 'HEAD')
  plant(
    tree,
    `${M}/0002_drop.sql`,
    `-- kit:contract released=${undeployed}
DROP VIEW "v_notes";
DROP TABLE "notes";`,
  )
  expect('released= a commit never deployed fails', 1, tree, 'not deployed on origin/deploy/main')

  // Every environment that applies the file must run the release first: a staging train is not enough.
  git(tree, 'update-ref', 'refs/remotes/origin/deploy/staging', undeployed)
  expect('released= deployed on staging only fails', 1, tree, 'not deployed on origin/deploy/main')
  git(tree, 'update-ref', 'refs/remotes/origin/deploy/main', undeployed)
  expect('released= deployed on every deploy branch passes', 0, tree)

  // Before the Deploy gate cutover, Cloudflare builds origin/main (and origin/staging): same-push fails.
  tree = newTree('pre-cutover')
  base = git(tree, 'rev-parse', 'HEAD')
  git(tree, 'update-ref', 'refs/remotes/origin/main', base)
  plant(tree, 'other.txt', 'code stops reading notes')
  commit(tree, '-m', 'code')
  const code = git(tree, 'rev-parse', 'HEAD')
  plant(
    tree,
    `${M}/0002_drop.sql`,
    `-- kit:contract released=${code}
DROP VIEW "v_notes";
DROP TABLE "notes";`,
  )
  expect(
    'pre-cutover: released= in the same push as the contract fails',
    1,
    tree,
    'not deployed on origin/main',
  )
  git(tree, 'update-ref', 'refs/remotes/origin/staging', code)
  git(tree, 'update-ref', 'refs/remotes/origin/main', code)
  expect('pre-cutover: released= already on origin/main and origin/staging passes', 0, tree)
  git(tree, 'update-ref', '-d', 'refs/remotes/origin/main')
  git(tree, 'update-ref', '-d', 'refs/remotes/origin/staging')
  expect(
    'released= with no deploy branch nor origin/main fails closed',
    1,
    tree,
    'cannot be checked',
  )

  // A contract already on every deploy branch is applied: it is not re-judged against the branches.
  commit(tree, '-m', 'contract')
  git(tree, 'update-ref', 'refs/remotes/origin/deploy/main', 'HEAD')
  git(tree, 'switch', '-q', '-c', 'side', base)
  plant(tree, 'side.txt', 'x')
  commit(tree, '-m', 'side')
  const side = git(tree, 'rev-parse', 'HEAD')
  git(tree, 'switch', '-q', 'main')
  plant(tree, `${M}/0002_drop.sql`, markedDrop(side))
  git(tree, 'commit', '-q', '-am', 'cherry')
  git(tree, 'update-ref', 'refs/remotes/origin/deploy/main', 'HEAD')
  expect('a contract already on every deploy branch is not re-judged', 0, tree)

  // Kit releases are not ancestors in the product, but unmarked removals still fail.
  tree = newTree('product-kit-contract')
  git(tree, 'update-ref', 'refs/remotes/origin/deploy/main', 'HEAD')
  plant(tree, `${M}/0002_drop.sql`, markedDrop(UNKNOWN_SHA))
  expect('kit repo: a kit contract naming an unknown release fails', 1, tree, 'does not resolve')
  plant(tree, 'config/product/inheritance.json', '{"version":1}')
  expect("product: a kit app's marked contract passes without its kit release", 0, tree)
  plant(
    tree,
    `${M}/0002_drop.sql`,
    `DROP VIEW "v_notes";
DROP TABLE "notes";`,
  )
  expect(
    'product: an unmarked destructive kit app migration still fails',
    1,
    tree,
    'table notes is gone',
  )

  // Grandfathered means an applied migration is pinned by both path and SHA256.
  tree = newTree('grandfathered')
  const legacy = `${M}/0002_legacy.sql`
  plant(
    tree,
    legacy,
    `DROP VIEW "v_notes";
DROP TABLE "notes";`,
  )
  pin(tree, 'kit', legacy)
  expect('grandfathered migration (path + sha256) passes', 0, tree)
  appendFileSync(join(tree, legacy), '-- edited\n')
  expect('an edited grandfathered migration fails', 1, tree, 'an applied migration was edited')
  plant(tree, 'config/kit/migrations-contract-grandfathered.txt', `${legacy} not-a-sha`)
  expect('a malformed register line is a config error', 1, tree, 'config error')

  // Both Wrangler config forms are read; the product register takes only product paths.
  tree = newTree('product')
  const apiDrop = 'apps/acme-api/db/1001_drop.sql'
  const webDrop = 'apps/acme-web/sql/1001_drop.sql'
  plant(
    tree,
    'apps/acme-api/wrangler.toml',
    `name = "acme-api"
[env.production]
d1_databases = [{ binding = "DB", migrations_dir = 'db' }]`,
  )
  plant(
    tree,
    'apps/acme-web/wrangler.jsonc',
    `{ // product web worker
  "d1_databases": [{ "binding": "DB", "migrations_dir": "sql" }]
}`,
  )
  plant(tree, 'apps/acme-api/db/1000_init.sql', 'CREATE TABLE "legacy_items" ("id" text);')
  plant(tree, apiDrop, 'DROP TABLE "legacy_items";')
  plant(tree, 'apps/acme-web/sql/1000_init.sql', 'CREATE TABLE "a" ("id" text);')
  plant(tree, webDrop, 'DROP TABLE "a";')
  expect('product migrations (single-quoted TOML, inline table) fail unmarked', 1, tree, apiDrop)
  expect('product migrations (wrangler.jsonc) fail unmarked', 1, tree, webDrop)
  mkdirSync(join(tree, 'config/product'), { recursive: true })
  pin(tree, 'product', apiDrop)
  pin(tree, 'product', webDrop, true)
  expect('product register grandfathers applied product migrations', 0, tree)
  pin(tree, 'product', `${M}/0001_init.sql`, true)
  expect(
    'product register naming a kit path is a config error',
    1,
    tree,
    'config/product/migrations-contract-grandfathered.txt',
  )

  // A misplaced product pin in the kit register used to escape both checks.
  pin(tree, 'product', apiDrop)
  pin(tree, 'kit', webDrop)
  expect(
    'kit register naming a product app path is a config error',
    1,
    tree,
    `config/kit/migrations-contract-grandfathered.txt:1: ${webDrop} is not a kit app path`,
  )

  // Protected prefixes, not a name pattern, identify kit apps.
  tree = newTree('example-named-product')
  git(tree, 'update-ref', 'refs/remotes/origin/deploy/main', 'HEAD')
  plant(tree, 'config/product/inheritance.json', '{"version":1}')
  plant(
    tree,
    'apps/example-acme-api/wrangler.toml',
    'name = "example-acme-api"\n[[d1_databases]]\nbinding = "DB"',
  )
  plant(tree, 'apps/example-acme-api/migrations/0001_init.sql', 'CREATE TABLE "jobs" ("id" text);')
  const acmeDrop = 'apps/example-acme-api/migrations/0002_drop.sql'
  plant(tree, acmeDrop, 'DROP TABLE "jobs";')
  pin(tree, 'kit', acmeDrop)
  expect(
    'kit register naming an example-* product app is a config error',
    1,
    tree,
    `${acmeDrop} is not a kit app path`,
  )
  writeFileSync(join(tree, 'config/kit/migrations-contract-grandfathered.txt'), '')
  plant(
    tree,
    acmeDrop,
    `-- kit:contract released=${UNKNOWN_SHA}
DROP TABLE "jobs";`,
  )
  expect(
    "product: an example-* product app's released= is still judged",
    1,
    tree,
    'does not resolve',
  )
  rmSync(join(tree, 'config/kit/zero-edit-zones.json'))
  expect('missing zero-edit zones fail closed', 1, tree, ZONES)

  tree = newTree('broken-wrangler')
  plant(tree, 'apps/example-api/wrangler.toml', 'd1_databases = [')
  expect('an unparseable wrangler config fails closed', 1, tree, 'unparseable')

  // A catalog copy (four header lines and the kit bytes) is judged at its source.
  const id = 'api_keys_rebuild'
  const moduleFile = '0003_api_keys_rebuild.sql'
  const apiKeys = 'CREATE TABLE "api_keys" ("id" text, "org" text);'
  /** A destructive Kit module, grandfathered at its journal path like 0015. */
  const rebuildModule = (tree: string) => {
    kitModule(tree, 'api_keys', '0002_api_keys.sql', apiKeys)
    kitModule(tree, id, moduleFile, 'DROP TABLE "api_keys";')
    pin(tree, 'kit', `${M}/${moduleFile}`)
    return join(tree, S, moduleFile)
  }
  tree = newTree('kit-module-copy')
  let kitSource = rebuildModule(tree)
  const headed = headedCopy(id, `${S}/${moduleFile}`, kitSource)
  plant(tree, 'apps/acme-api/migrations/0001_kit_init.sql', apiKeys)
  const productCopy = join(tree, 'apps/acme-api/migrations/0002_kit_api_keys_rebuild.sql')
  writeFileSync(productCopy, headed)
  expect('a headed kit-schema-sync copy of a catalog module passes', 0, tree)
  appendFileSync(productCopy, '-- product edit\n')
  expect(
    'an edited kit module copy is judged like any product migration',
    1,
    tree,
    '0002_kit_api_keys_rebuild.sql',
  )

  // The starter is a kit app but its canonical copies are still judged at source.
  tree = newTree('starter-kit-module-copy')
  kitSource = rebuildModule(tree)
  plant(
    tree,
    'apps/starter-api/wrangler.toml',
    'name = "starter-api"\n[[d1_databases]]\nbinding = "DB"',
  )
  plant(tree, 'apps/starter-api/migrations/0001_init.sql', apiKeys)
  const starterCopy = join(tree, 'apps/starter-api/migrations/0002_kit_api_keys_rebuild.sql')
  writeFileSync(starterCopy, headed)
  expect('starter: headed catalog copy passes', 0, tree)
  appendFileSync(starterCopy, '-- edited\n')
  expect('starter: edited payload is judged', 1, tree, '0002_kit_api_keys_rebuild.sql')
  copyFileSync(kitSource, starterCopy)
  expect('starter: unheaded catalog bytes are judged', 1, tree, '0002_kit_api_keys_rebuild.sql')
  writeFileSync(
    starterCopy,
    `-- kit-schema: api_keys_rebuild\n\n-- malformed header\n\n${readFileSync(kitSource, 'utf8')}`,
  )
  expect('starter: malformed header is judged', 1, tree, '0002_kit_api_keys_rebuild.sql')

  // ADR-0027 D9: the Kit SQL source is its own required chain, never a catalog copy of itself.
  const sourceDrop = `${S}/0002_drop.sql\n  view v_notes is gone`
  tree = newTree('kit-source-judged', ['example-api'])
  kitModule(tree, 'x', '0002_drop.sql', 'DROP VIEW "v_notes";')
  expect('kit: a destructive unmarked source module fails', 1, tree, sourceDrop)
  pin(tree, 'kit', `${M}/0002_drop.sql`)
  expect('a source module pinned at its journal path is grandfathered', 0, tree)
  writeFileSync(join(tree, REGISTER), '')
  plant(tree, 'config/product/inheritance.json', '{"version":1}')
  writeFileSync(
    join(tree, M, '0002_drop.sql'),
    headedCopy('x', `${S}/0002_drop.sql`, join(tree, S, '0002_drop.sql')),
  )
  expect(
    'a headed copy in another kit app remains independently checked',
    1,
    tree,
    `${M}/0002_drop.sql\n  view v_notes is gone`,
  )
  omitExampleApi(tree)
  expect('product without example-api: the source is still judged', 1, tree, sourceDrop)

  // A contract the Kit journal applied before the move keeps its verdict at the journal path.
  tree = newTree('source-released-at-journal')
  plant(tree, `${M}/0002_drop.sql`, markedDrop(UNKNOWN_SHA))
  commit(tree, '-m', 'applied contract')
  git(tree, 'update-ref', 'refs/remotes/origin/deploy/main', 'HEAD')
  kitModule(tree, 'drop', '0002_drop.sql', markedDrop(UNKNOWN_SHA))
  expect('kit: a source contract the journal already applied passes', 0, tree)

  tree = newTree('kit-source-config')
  plant(tree, `${S}/0002_extra.sql`, 'CREATE TABLE "extra" ("id" text);')
  expect('an uncatalogued source file fails', 1, tree, 'uncatalogued file in the Kit SQL source')
  rmSync(join(tree, S, '0002_extra.sql'))
  appendFileSync(join(tree, S, '0001_init.sql'), '-- edited\n')
  expect(
    'a source file off its kitSha256 fails',
    1,
    tree,
    'differs from the kitSha256 of module init',
  )
  rmSync(join(tree, S), { recursive: true })
  expect(
    'a missing source fails closed',
    1,
    tree,
    'config error: packages/db/kit-schema: the Kit SQL source',
  )
  rmSync(join(tree, CATALOG))
  expect('a missing catalog fails closed', 1, tree, `config error: ${CATALOG}: missing`)

  // The source is Package data holding its own bytes (ADR-0027 D9): no link, no App path.
  const linked = `${S}/0001_init.sql\n  is not a regular file`
  tree = newTree('kit-source-link', ['example-api'])
  rmSync(join(tree, S, '0001_init.sql'))
  symlinkSync(join('../../..', M, '0001_init.sql'), join(tree, S, '0001_init.sql'))
  expect('kit: a source file linked to its journal copy fails', 1, tree, linked)
  omitExampleApi(tree)
  expect('product without example-api: a dangling source link fails', 1, tree, linked)
  const ownCopy = `${M}/0001_init.sql\n  is not its own regular file`
  tree = newTree('kit-journal-link')
  rmSync(join(tree, M, '0001_init.sql'))
  symlinkSync(join('../../..', S, '0001_init.sql'), join(tree, M, '0001_init.sql'))
  expect('kit: a journal copy linked to the source fails', 1, tree, ownCopy)
  rmSync(join(tree, M, '0001_init.sql'))
  linkSync(join(tree, S, '0001_init.sql'), join(tree, M, '0001_init.sql'))
  expect('kit: a journal copy hard-linked to the source fails', 1, tree, ownCopy)
  tree = newTree('kit-journal-dir-link')
  renameSync(join(tree, M), join(tree, 'journal-copy'))
  symlinkSync(join('../..', 'journal-copy'), join(tree, M))
  expect(
    'kit: a journal reached through a symlink fails',
    1,
    tree,
    'Kit journal is reached through',
  )
  tree = newTree('kit-source-dir-link')
  renameSync(join(tree, S), join(tree, 'elsewhere'))
  symlinkSync(join('../..', 'elsewhere'), join(tree, S))
  expect('a source reached through a symlink fails', 1, tree, 'reached through a symlink')
  // The gate judges the directory @kit/db/kit-schema reads, never another copy.
  const notSource = `is not ${S}, the directory @kit/db/kit-schema reads`
  for (const [label, root] of [
    ['the App journal', M],
    ['another Package directory', 'packages/db/alternate'],
  ]) {
    tree = newTree(`kit-source-root-${label.split(' ').at(-1)}`)
    cpSync(join(tree, S), join(tree, root), { recursive: true, force: false })
    const moved = { ...JSON.parse(readFileSync(join(tree, CATALOG), 'utf8')), source_root: root }
    plant(tree, CATALOG, JSON.stringify(moved))
    expect(`a source_root naming ${label} fails`, 1, tree, notSource)
  }

  // Kit only: the journal holds a byte-identical copy of every catalogued module.
  tree = newTree('kit-journal-copy')
  appendFileSync(join(tree, M, '0001_init.sql'), '-- edited\n')
  expect(
    'kit: a journal copy that differs from the source fails',
    1,
    tree,
    'differs from the Kit SQL source',
  )
  plant(tree, 'config/product/inheritance.json', '{"version":1}')
  expect('product: the journal is not compared with the source', 0, tree)
  rmSync(join(tree, 'config/product'), { recursive: true })
  rmSync(join(tree, M, '0001_init.sql'))
  expect(
    'kit: a catalogued module missing from the journal fails',
    1,
    tree,
    'module init is missing',
  )

  // The Kit's real catalog, source and register: 0015 grandfathered, 0019 released.
  const modules = JSON.parse(readFileSync(realCatalog, 'utf8')).modules.length
  tree = realKitTree('real-product')
  seedRoster(tree, ['example-api'])
  initRepo(tree)
  omitExampleApi(tree)
  expect(
    'product without example-api: the real catalog passes unchanged',
    0,
    tree,
    `OK (${modules} migration(s), 1 grandfathered`,
  )
  tree = realKitTree('real-kit')
  seedRoster(tree, [])
  cpSync(realSource, join(tree, M), { recursive: true, verbatimSymlinks: true })
  initRepo(tree)
  git(tree, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
  expect(
    'kit: the real catalog, source and journal pass unchanged',
    0,
    tree,
    `OK (${2 * modules} migration(s), 2 grandfathered`,
  )

  const drop = `${M}/0002_drop.sql`
  // Roxabi/roxabi-boilerplate-cf#591 — empty baseline is an initial snapshot only when the raw
  // worktree bytes match a reachable parentless commit. Not a deploy proof.
  tree = newTree('snapshot-root')
  plant(tree, `${M}/0002_drop.sql`, markedDrop(UNKNOWN_SHA))
  commit(tree, '--amend', '-m', 'root')
  expect('snapshot: marked destructive file in the parentless root passes', 0, tree)
  plant(tree, 'apps/example-api/src/extra.ts', 'export const extra = 1')
  commit(tree, '-m', 'code-only')
  expect('snapshot: a code-only descendant of that root still passes', 0, tree)

  tree = newTree('snapshot-missing-marker')
  plant(
    tree,
    `${M}/0002_drop.sql`,
    `DROP VIEW "v_notes";
DROP TABLE "notes";`,
  )
  commit(tree, '--amend', '-m', 'root')
  expect('snapshot: missing marker still fails', 1, tree, 'table notes is gone')

  tree = newTree('snapshot-malformed-marker')
  plant(
    tree,
    `${M}/0002_drop.sql`,
    `-- kit:contract released=<ref>
DROP VIEW "v_notes";
DROP TABLE "notes";`,
  )
  commit(tree, '--amend', '-m', 'root')
  expect('snapshot: a non-sha released= still fails', 1, tree, 'not a full 40-hex')

  tree = newTree('snapshot-already-contains')
  plant(tree, `${M}/0002_drop.sql`, markedDrop(UNKNOWN_SHA))
  commit(tree, '--amend', '-m', 'root')
  const root = git(tree, 'rev-parse', 'HEAD')
  plant(tree, `${M}/0002_drop.sql`, markedDrop(root))
  commit(tree, '--amend', '-m', 'root')
  expect(
    'snapshot: released= naming a commit that already contains the file fails',
    1,
    tree,
    'already contains',
  )

  // Clean filter strips DIRTY on add and hash-object, but not with --no-filters.
  tree = newTree('snapshot-dirty-filter')
  plant(tree, '.gitattributes', '*.sql filter=sqlnorm')
  git(tree, 'config', 'filter.sqlnorm.clean', "sed 's/DIRTY//g'")
  plant(
    tree,
    drop,
    `${markedDrop(UNKNOWN_SHA)}
-- DIRTY`,
  )
  commit(tree, '--amend', '-m', 'root')
  const rootBlob = git(tree, 'rev-parse', `HEAD:${drop}`)
  const filtered = git(tree, 'hash-object', '--', drop)
  const raw = git(tree, 'hash-object', '--no-filters', '--', drop)
  suite.test('clean filter normalizes dirty SQL to the root blob', () => {
    assert.equal(filtered, rootBlob)
    assert.notEqual(raw, rootBlob)
  })
  expect(
    'snapshot: dirty SQL a clean filter would normalize still fails',
    1,
    tree,
    'cannot be checked',
  )

  tree = newTree('snapshot-later')
  plant(tree, drop, markedDrop(UNKNOWN_SHA))
  commit(tree, '-m', 'contract')
  expect(
    'snapshot: a marked destructive file added after the root fails closed',
    1,
    tree,
    'cannot be checked',
  )

  const src = newTree('shallow-src')
  plant(src, drop, markedDrop(UNKNOWN_SHA))
  commit(src, '-m', 'contract')
  const shallow = join(tmp, 'shallow-non-root')
  const clone = run(
    'git',
    ['clone', '-q', '--depth', '1', '--no-local', `file://${src}`, shallow],
    { env },
  )
  assert.equal(clone.code, 0, clone.stderr)
  git(shallow, 'remote', 'remove', 'origin')
  const shallowStatus = run('git', ['-C', shallow, 'rev-parse', '--is-shallow-repository'], { env })
  if (chomp(shallowStatus.stdout) !== 'true') {
    suite.report('shallow fixture is not shallow', false)
  }
  const remotes = run(
    'git',
    ['-C', shallow, 'for-each-ref', '--format=%(refname)', 'refs/remotes'],
    { env },
  )
  if (chomp(remotes.stdout)) {
    suite.report('shallow fixture still has remote-tracking refs', false)
  }
  const tip = run('git', ['-C', shallow, '--no-replace-objects', 'cat-file', 'commit', 'HEAD'], {
    env,
  })
  const header = tip.stdout.split('\n\n', 1)[0]
  if (tip.code !== 0 || !/^parent /m.test(header))
    suite.report('shallow tip object has no parent header', false)
  expect('snapshot: a shallow non-root does not waive', 1, shallow, 'cannot be checked')

  tree = newTree('snapshot-unreachable')
  plant(tree, drop, markedDrop(UNKNOWN_SHA))
  commit(tree, '-m', 'contract')
  const hidden = git(tree, 'commit-tree', 'HEAD^{tree}', '-m', 'hidden-root')
  git(tree, 'update-ref', 'refs/heads/hidden', hidden)
  if (run('git', ['-C', tree, 'cat-file', '-e', `${hidden}^{commit}`], { env }).code !== 0) {
    suite.report('unreachable root object is missing', false)
  }
  if (run('git', ['-C', tree, 'merge-base', '--is-ancestor', hidden, 'HEAD'], { env }).code === 0) {
    suite.report('hidden root is reachable from HEAD', false)
  }
  expect('snapshot: an unreachable matching root does not waive', 1, tree, 'cannot be checked')

  tree = newTree('snapshot-graft')
  plant(tree, drop, markedDrop(UNKNOWN_SHA))
  commit(tree, '--amend', '-m', 'root')
  const graftRoot = git(tree, 'rev-parse', 'HEAD')
  plant(tree, 'apps/example-api/src/extra.ts', 'export const extra = 1')
  commit(tree, '-m', 'code-only')
  plant(tree, '.git/info/grafts', `${git(tree, 'rev-parse', 'HEAD')} ${graftRoot}`)
  const grafted = run('git', ['-C', tree, 'rev-list', '--max-parents=0', 'HEAD'], { env })
  if (chomp(grafted.stdout) !== graftRoot) {
    suite.report('grafted walk does not expose the matching actual root', false)
  }
  expect('snapshot: an active graft does not waive', 1, tree, 'cannot be checked')

  tree = newTree('snapshot-replace')
  plant(tree, drop, markedDrop(UNKNOWN_SHA))
  commit(tree, '--amend', '-m', 'root')
  const replacement = git(tree, 'commit-tree', git(tree, 'mktree'), '-m', 'replace')
  git(tree, 'replace', 'HEAD', replacement)
  const replacements = run(
    'git',
    ['-C', tree, 'for-each-ref', '--format=%(refname)', 'refs/replace'],
    { env },
  )
  if (!chomp(replacements.stdout)) {
    suite.report('replace fixture created no refs/replace', false)
  }
  expect('snapshot: an active replace ref does not waive', 1, tree, 'cannot be checked')

  tree = newTree('snapshot-baseline-lacks-file')
  plant(tree, drop, markedDrop(UNKNOWN_SHA))
  commit(tree, '--amend', '-m', 'root')
  const other = git(tree, 'commit-tree', git(tree, 'mktree'), '-m', 'other')
  git(tree, 'update-ref', 'refs/remotes/origin/main', other)
  if (
    run('git', ['-C', tree, 'cat-file', '-e', `refs/remotes/origin/main:${drop}`], { env }).code ===
    0
  ) {
    suite.report('baseline fixture contains the migration', false)
  }
  expect('snapshot: a baseline that lacks the file does not waive', 1, tree, 'does not resolve')
}

try {
  fixtures()
  mixedOmission()
  await suite.finish()
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
