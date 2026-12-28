#!/usr/bin/env bun
import assert from 'node:assert/strict'
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createGateLaunch } from './lib/gate-launch'
import { hermeticGitEnv } from './lib/hermetic-git'
import { loadKitApps } from './lib/kit-apps'
import { readCatalog } from './lib/kit-schema-input'
import { lifecycleFixtures } from './lib/lifecycle-self-test'
import { declareOmission, LOADER_FILES } from './lib/omission-fixture.ts'
import { run, type SelfTestSuite } from './lib/self-test'

const root = resolve(import.meta.dir, '../..')
const extract = join(root, 'scripts/kit/extract-dry-run.ts')
const ban = join(root, 'scripts/kit/check-banned-strings.ts')
const zones = 'config/kit/zero-edit-zones.json'
const gate = createGateLaunch(root, join(root, 'scripts/kit/test-extract-dry-run.ts'))
const env = hermeticGitEnv()
delete env.GITHUB_REPOSITORY

function write(dir: string, file: string, content: string) {
  const path = join(dir, file)
  mkdirSync(resolve(path, '..'), { recursive: true })
  writeFileSync(path, content)
}

function copy(dir: string, file: string) {
  const path = join(dir, file)
  mkdirSync(resolve(path, '..'), { recursive: true })
  copyFileSync(join(root, file), path)
}

function git(dir: string, ...args: string[]) {
  const result = run(
    'git',
    ['-c', 'user.email=extract-test@example.com', '-c', 'user.name=extract-test', ...args],
    { cwd: dir, env },
  )
  assert.equal(result.code, 0, result.stderr)
  return result.stdout.trim()
}

function seedAppScopes(dir: string) {
  copy(dir, zones)
  for (const app of [
    'example-alerts',
    'example-api',
    'example-web',
    'mcp-example',
    'starter-api',
    'starter-web',
    'starter-web-shell',
  ])
    write(dir, `apps/${app}/package.json`, JSON.stringify({ name: `@fixture/${app}` }))
  mkdirSync(join(dir, 'apps/example-api/src/routes'), { recursive: true })
  mkdirSync(join(dir, 'apps/example-web/src'), { recursive: true })
}

function repo(dir: string, origin = 'Roxabi/roxabi-boilerplate-cf', product = false) {
  seedAppScopes(dir)
  git(dir, 'init', '-q')
  write(dir, 'README', 'fixture\n')
  git(dir, 'add', 'README', 'config')
  git(dir, 'commit', '-q', '-m', 'init')
  git(dir, 'remote', 'add', 'origin', `https://github.com/${origin}.git`)
  if (product)
    write(
      dir,
      'config/product/inheritance.json',
      '{"version":1,"upstreamCommit":"deadbeefdeadbeefdeadbeefdeadbeefdeadbeef"}\n',
    )
  for (const file of ['package.json', 'turbo.jsonc', 'biome.json']) write(dir, file, '{}\n')
  for (const pkg of 'core types auth db storage ui email mcp flows tasks comments notifications slack api-client i18n changelog production-alerts otel'.split(
    ' ',
  )) {
    write(dir, `packages/${pkg}/package.json`, `{"name":"@kit/${pkg}"}\n`)
  }
  for (const [app, imports] of [
    ['example-alerts', 'production-alerts'],
    [
      'example-api',
      'core auth db storage email flows tasks comments notifications slack otel production-alerts',
    ],
    ['example-web', 'ui types i18n api-client auth'],
    ['mcp-example', 'mcp'],
  ]) {
    write(
      dir,
      `apps/${app}/imports.ts`,
      imports
        .split(' ')
        .map((pkg) => `import '@kit/${pkg}'\n`)
        .join(''),
    )
  }
  write(dir, 'apps/example-api/src/changelog.ts', "import '@kit/changelog/server'\n")
  write(dir, 'apps/example-web/src/changelog.tsx', "import '@kit/changelog/react'\n")
  write(dir, 'apps/starter-api/kit-schema-manifest.json', '{"sets":["core","audit"]}\n')
  for (const file of [
    'docs/kit/architecture/adr/0001-primary-axis-packages-compose-apps.md',
    'scripts/kit/check-zero-edit-zones.ts',
    ...LOADER_FILES,
    'scripts/kit/lib/physical-path.ts',
    'scripts/kit/lib/product-dependabot.ts',
  ])
    copy(dir, file)
  return dir
}

function bun(script: string, overrides: NodeJS.ProcessEnv) {
  return run('bun', [...gate.flags, script], {
    cwd: root,
    env: { ...env, ...overrides },
    mergeOutput: true,
  })
}

function runGate(dir: string, overrides: NodeJS.ProcessEnv = {}) {
  return bun(extract, { EXTRACT_ROOT: dir, ...overrides })
}

function expect(
  suite: SelfTestSuite,
  name: string,
  invoke: () => ReturnType<typeof run>,
  code?: number,
  pattern?: RegExp,
  excluded?: RegExp,
) {
  suite.test(name, () => {
    const result = invoke()
    if (code !== undefined) assert.equal(result.code, code, result.stdout)
    if (pattern) assert.match(result.stdout, pattern)
    if (excluded) assert.doesNotMatch(result.stdout, excluded)
  })
}

function mode(dir: string, overrides: NodeJS.ProcessEnv = {}) {
  return bun(join(root, 'scripts/kit/resolve-tree-identity.ts'), { ROOT: dir, ...overrides })
}

type Expect = (
  ...args: Parameters<typeof expect> extends [SelfTestSuite, ...infer Args] ? Args : never
) => void

function identityCases(tmp: string, expect: Expect) {
  const residency = join(tmp, 'residency')
  const schema = "import { sqliteTable, text } from 'drizzle-orm/sqlite-core'\n"
  write(
    residency,
    'packages/auth/src/schema.ts',
    `${schema}export const baOrganization = sqliteTable('organization', { id: text('id').primaryKey() })\n`,
  )
  write(
    residency,
    'apps/example-api/src/bad-schema.ts',
    `${schema}export const bad = sqliteTable('organization', { id: text('id').primaryKey() })\n`,
  )
  const runResidency = () =>
    bun(join(root, 'scripts/kit/extract-residency.ts'), { EXTRACT_ROOT: residency })
  expect('residency rejects kit table in apps', runResidency, 1)

  const nonAllowlisted = repo(join(tmp, 'allowlist-fail'))
  mkdirSync(join(nonAllowlisted, 'apps/acme-api'))
  expect('allowlist rejects acme-api in kit mode', () => runGate(nonAllowlisted), 1)
  rmSync(join(residency, 'apps/example-api/src/bad-schema.ts'))
  write(
    residency,
    'apps/example-api/src/own-schema.ts',
    `${schema}export const note = sqliteTable('demo_note', { id: text('id').primaryKey() })\n`,
  )
  expect('residency passes once apps own no kit table', runResidency, 0)

  const live = existsSync(join(root, 'config/product/inheritance.json')) ? 'product' : 'kit'
  expect(`live tree classifies ${live}`, () => mode(root), 0, new RegExp(`^mode=${live}`))
  const productOrigin = 'acme/product-consumer'
  const product = repo(join(tmp, 'product-pass'), productOrigin, true)
  mkdirSync(join(product, 'apps/acme-api'))
  expect('product tree classifies product', () => mode(product), 0, /^mode=product /)
  expect(
    'product tree notes acme-api in product mode',
    () => runGate(product),
    undefined,
    /NOTE: product app present \(expected on product tree\): apps\/acme-api/,
  )
  const kit = repo(join(tmp, 'kit-fail'))
  mkdirSync(join(kit, 'apps/acme-api'))
  expect('kit fixture classifies kit', () => mode(kit), 0, /^mode=kit /)
  expect('kit fixture rejects acme-api', () => runGate(kit), 1)

  const sentinel = join(tmp, 'harness-sentinel')
  writeFileSync(sentinel, '')
  const harness = (mode: string) => ({ EXTRACT_MODE: mode, EXTRACT_HARNESS_SENTINEL: sentinel })
  expect(
    'harness force-kit on product tree → kit mode',
    () => mode(product, harness('kit')),
    0,
    /^mode=kit /,
  )
  expect(
    'product + EXTRACT_MODE=kit + sentinel fails allowlist',
    () => runGate(product, harness('kit')),
    1,
  )
  expect(
    'EXTRACT_MODE=mono without sentinel rejected',
    () => mode(kit, { EXTRACT_MODE: 'mono' }),
    1,
  )
  expect(
    'kit + mono sentinel stays kit (no allowlist bypass)',
    () => mode(kit, harness('mono')),
    0,
    /^mode=kit /,
  )
  expect('kit + mono sentinel still rejects acme-api', () => runGate(kit, harness('mono')), 1)
  expect(
    'kit + product sentinel stays kit mode',
    () => mode(kit, harness('product')),
    0,
    /^mode=kit /,
  )
  expect('kit + product sentinel still rejects acme-api', () => runGate(kit, harness('product')), 1)
  return kit
}

function inventoryCases(tmp: string, kit: string, expect: Expect) {
  const productOrigin = 'acme/product-consumer'
  const tools = repo(join(tmp, 'tools-fail'))
  write(tools, 'tools/checker.sh', '#!/bin/sh\n')
  expect('tools/ resurrection fails', () => runGate(tools), 1, /tools\/ must stay empty/)
  const bound = repo(join(tmp, 'bound'))
  write(bound, 'tools/checker.sh', '#!/bin/sh\n')
  for (const file of [
    'config/kit/bunfig.gates.toml',
    'scripts/kit/extract-dry-run.ts',
    'scripts/kit/lib/extract-process.ts',
    'scripts/kit/root-gate-better-auth-source.ts',
    'scripts/kit/root-gate-better-auth-namespace.ts',
  ])
    copy(bound, file)
  symlinkSync(join(root, 'node_modules'), join(bound, 'node_modules'), 'dir')
  const { scripts } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  write(
    bound,
    'package.json',
    JSON.stringify({ scripts: { 'extract-dry-run': scripts['extract-dry-run'] } }),
  )
  expect(
    'an exported EXTRACT_ROOT cannot re-point extract-dry-run',
    () =>
      run('bun', [...gate.flags, 'run', 'extract-dry-run'], {
        cwd: bound,
        env: { ...env, EXTRACT_ROOT: kit },
        mergeOutput: true,
      }),
    1,
    /tools\/ must stay empty/,
  )
  const starter = repo(join(tmp, 'starter-scope-fail'))
  rmSync(join(starter, 'apps/starter-api/kit-schema-manifest.json'))
  expect(
    'starter without manifest fails',
    () => runGate(starter),
    1,
    /found \(unreadable manifest\)/,
  )
  const sets = (...sets: string[]) =>
    write(
      starter,
      'apps/starter-api/kit-schema-manifest.json',
      JSON.stringify({ version: 1, sets, modules: {} }),
    )
  sets('core', 'audit', 'flows')
  expect(
    'starter with an opt-in set fails',
    () => runGate(starter),
    1,
    /found \["core","audit","flows"\]/,
  )
  sets('audit,core')
  expect(
    'starter with one joined set id fails',
    () => runGate(starter),
    1,
    /found \["audit,core"\]/,
  )
  sets('core', 'audit')
  expect(
    'starter with core and audit passes the scope check',
    () => runGate(starter),
    undefined,
    /[=]= extract-dry-run: banlist/,
    /must sync only/,
  )

  const branded = repo(join(tmp, 'branded-fail'))
  mkdirSync(join(branded, 'apps/example-web-branded'))
  expect(
    'kit rejects example-web-branded',
    () => runGate(branded),
    1,
    /UNEXPECTED app \(not in kit allowlist\): apps\/example-web-branded/,
  )
  const brandedProduct = repo(join(tmp, 'branded-product-fail'), productOrigin, true)
  mkdirSync(join(brandedProduct, 'apps/example-web-branded'))
  expect(
    'product rejects example-web-branded',
    () => runGate(brandedProduct),
    1,
    /UNEXPECTED app \(reserved kit name, not yet extracted\): apps\/example-web-branded/,
  )
  const hidden = repo(join(tmp, 'hidden-app-fail'))
  mkdirSync(join(hidden, 'apps/.share-api'))
  expect(
    'kit rejects hidden app dir',
    () => runGate(hidden),
    1,
    /UNEXPECTED app \(not in kit allowlist\): apps\/.share-api/,
  )
  if (process.platform === 'linux') {
    const encoded = repo(join(tmp, 'encoding'))
    mkdirSync(Buffer.concat([Buffer.from(`${encoded}/apps/acme-`), Buffer.from([0xff])]))
    expect(
      'app directory with invalid UTF-8 is refused, not decoded lossily',
      () => runGate(encoded),
      1,
      /non-UTF-8 path is not supported/,
    )
  }
  const newlineApp = repo(join(tmp, 'newline-app'))
  mkdirSync(join(newlineApp, 'apps/example-api\nmcp-example'))
  expect(
    'kit allowlist treats a newline-containing app as one path',
    () => runGate(newlineApp),
    1,
    /UNEXPECTED app.*example-api\nmcp-example/,
  )
}

function changelogCases(tmp: string, expect: Expect) {
  const changelog = repo(join(tmp, 'changelog-imports'), 'go-silex/unkillable-kit')
  copy(changelog, 'scripts/kit/check-banned-strings.ts')
  copy(changelog, 'config/kit/bunfig.gates.toml')
  expect(
    'changelog source imports pass for both examples',
    () => runGate(changelog),
    undefined,
    /no orphan workspace packages/,
  )
  for (const [app, file] of [
    ['example-api', 'changelog.ts'],
    ['example-web', 'changelog.tsx'],
  ]) {
    const dir = join(changelog, 'apps', app)
    const original = join(dir, 'src', file)
    const moved = join(dir, file)
    write(dir, 'package.json', '{"dependencies":{"@kit/changelog":"workspace:*"}}\n')
    renameSync(original, moved)
    write(dir, `src/${file}`, "// import '@kit/changelog'\nexport const label = '@kit/changelog'\n")
    expect(
      `${app} requires a changelog source import`,
      () => runGate(changelog),
      1,
      new RegExp(`${app} must import @kit/changelog`),
    )
    const testFiles = [
      'changelog.test.ts',
      'changelog.spec.ts',
      'test/changelog.ts',
      '__tests__/changelog.ts',
      'tests/changelog.ts',
      '__fixtures__/changelog.ts',
      'nested/test/changelog.ts',
    ]
    for (const path of testFiles) write(dir, `src/${path}`, readFileSync(moved, 'utf8'))
    const diagnostic = new RegExp(`${app} must import @kit/changelog at runtime`)
    expect(`${app} rejects test-only changelog imports`, () => runGate(changelog), 1, diagnostic)
    for (const path of testFiles) rmSync(join(dir, 'src', path))
    write(
      dir,
      `src/${file}`,
      `import type { A } from '@kit/changelog'
import { type B, type C } from '@kit/changelog'
export type { D } from '@kit/changelog'
export { type E } from '@kit/changelog'
export type * from '@kit/changelog'
export type F = import('@kit/changelog').F
`,
    )
    expect(
      `${app} rejects type-only changelog imports and re-exports`,
      () => runGate(changelog),
      1,
      diagnostic,
    )
    write(
      dir,
      `src/${file}`,
      `declare module 'fixture-ambient' {
  import { journal } from '@kit/changelog'
  export { journal }
}
`,
    )
    expect(`${app} rejects ambient changelog imports`, () => runGate(changelog), 1, diagnostic)
    renameSync(moved, original)
  }
  write(changelog, 'scripts/kit/check-banned-strings.ts', "process.kill(process.pid, 'SIGTERM')\n")
  expect(
    'signalled gate child cannot continue to success',
    () => runGate(changelog),
    143,
    /extract-dry-run: banlist/,
    /every package imported|extract-dry-run: OK/,
  )
}

function checkBanlistEntryAlias(dir: string, expect: Expect) {
  if (process.platform !== 'linux') return
  const alias = join(dir, 'scripts/kit/check-banned-strings.ts')
  mkdirSync(resolve(alias, '..'), { recursive: true })
  symlinkSync(ban, alias)
  const runAlias = (override: string) =>
    run(process.execPath, [...gate.flags, alias], {
      cwd: root,
      env: { ...env, ZERO_EDIT_ROOT: override },
      mergeOutput: true,
    })
  expect(
    'banlist refuses a default root hidden by a cross-root script symlink',
    () => runAlias(''),
    1,
    /check-banned-strings: cannot enter root: default root differs from the script entry root/,
    /BANLIST HIT|check-banned-strings: OK/,
  )
  expect(
    'banlist permits an explicit root when launched through a cross-root script symlink',
    () => runAlias(dir),
    1,
    /packages\/leak\.ts:1:share-mcp\nBANLIST HIT: pattern \/share-mcp\/ under packages/,
  )
}

function checkBanlistCdpath(cwd: string, tmp: string, expect: Expect) {
  const search = join(tmp, 'ban-cdpath-search')
  const clean = join(cwd, 'target')
  const dirty = join(search, 'target')
  for (const dir of [clean, dirty]) {
    seedAppScopes(dir)
    mkdirSync(join(dir, 'packages'))
  }
  write(cwd, 'packages/cwd.ts', 'private_acl\n')
  write(dirty, 'packages/leak.ts', 'share-mcp\n')
  const runCdpath = (dir: string, cdpath: string | undefined) =>
    run(process.execPath, [...gate.flags, ban], {
      cwd,
      env: { ...env, PWD: cwd, ZERO_EDIT_ROOT: dir, CDPATH: cdpath },
      mergeOutput: true,
    })
  expect(
    'banlist refuses a bare override that CDPATH could redirect to a different tree',
    () => runCdpath('target', search),
    1,
    /ambiguous under CDPATH: target; use \.\/target or an absolute path/,
    /BANLIST HIT:|check-banned-strings: OK/,
  )
  for (const [label, dir, cdpath] of [
    ['explicit relative root with CDPATH', './target', search],
    ['absolute root with CDPATH', clean, search],
    ['bare root with CDPATH unset', 'target', undefined],
    ['bare root with CDPATH empty', 'target', ''],
  ] as const) {
    expect(
      `banlist scans the clean local tree for ${label}`,
      () => runCdpath(dir, cdpath),
      0,
      /check-banned-strings: OK/,
      /BANLIST HIT:/,
    )
  }
}

function checkBanlistPhysicalMode(logical: string, target: string, expect: Expect) {
  const physical = 'braceexpand:physical'
  const absolute = `${logical}/link/../target`
  const relative = 'link/../target'
  const runWithOptions = (dir: string, shellopts: string | undefined) =>
    run(process.execPath, [...gate.flags, ban], {
      cwd: logical,
      env: { ...env, PWD: logical, ZERO_EDIT_ROOT: dir, SHELLOPTS: shellopts },
      mergeOutput: true,
    })
  for (const [label, dir] of [
    ['absolute', absolute],
    ['relative', relative],
  ] as const) {
    expect(
      `banlist refuses an ambiguous ${label} root under SHELLOPTS=physical`,
      () => runWithOptions(dir, physical),
      1,
      /check-banned-strings: cannot enter root: ambiguous under SHELLOPTS=physical; use an absolute path without \.\./,
      /BANLIST HIT|check-banned-strings: OK/,
    )
  }
  for (const [label, dir, shellopts] of [
    ['absolute root without .. under SHELLOPTS=physical', target, physical],
    ['relative root with SHELLOPTS unset', relative, undefined],
    ['absolute root with only a substring match in SHELLOPTS', absolute, 'braceexpand:physicality'],
  ] as const) {
    expect(
      `banlist scans the clean logical tree: ${label}`,
      () => runWithOptions(dir, shellopts),
      0,
      /check-banned-strings: OK/,
      /BANLIST HIT/,
    )
  }
}

function checkBanlistPhysicalDefault(checkout: string, expect: Expect) {
  if (process.platform !== 'linux') return
  const script = 'scripts/kit/check-banned-strings.ts'
  for (const file of [script, ...LOADER_FILES, 'scripts/kit/lib/physical-path.ts']) {
    copy(checkout, file)
  }
  const alias = join(checkout, 'alias/one/kit')
  mkdirSync(dirname(alias), { recursive: true })
  symlinkSync(join(checkout, 'scripts/kit'), alias)
  expect(
    'banlist discovers the default checkout through a symlinked entry directory in physical mode',
    () =>
      run(process.execPath, [...gate.flags, join(alias, 'check-banned-strings.ts')], {
        cwd: checkout,
        env: { ...env, ZERO_EDIT_ROOT: undefined, SHELLOPTS: 'braceexpand:physical' },
        mergeOutput: true,
      }),
    0,
    /check-banned-strings: OK/,
  )
}

const runBan = (dir: string, overrides: NodeJS.ProcessEnv = {}, mergeOutput = true) =>
  run(process.execPath, [...gate.flags, ban], {
    cwd: root,
    env: { ...env, ZERO_EDIT_ROOT: dir, ...overrides },
    mergeOutput,
  })

function checkBanlistTrackedFiles(
  tmp: string,
  scanners: ReadonlyArray<readonly [tool: string, path: string | undefined]>,
  expect: Expect,
  suite: SelfTestSuite,
) {
  const parent = join(tmp, 'ban-ignore-parent')
  const dir = join(parent, 'checkout')
  seedAppScopes(dir)
  git(dir, 'init', '-q')

  const leak = 'export const leak = "share-mcp"\n'
  const rules = [
    ['parent-ignore', parent, '.ignore'],
    ['parent-rgignore', parent, '.rgignore'],
    ['local-exclude', dir, '.git/info/exclude'],
    ['nested-rgignore', dir, 'packages/core/.rgignore'],
    ['nested-ignore', dir, 'packages/core/.ignore'],
    ['nested-gitignore', dir, 'packages/core/.gitignore'],
  ] as const
  const ignoredBuild = 'packages/core/build/output.ts'
  const trackedBuild = 'packages/core/build/fixture.ts'
  const ordinary = 'packages/core/untracked-ordinary.ts'
  const global = 'packages/core/global-exclude'
  const tracked = [
    trackedBuild,
    `${global}-tracked.ts`,
    ...rules.map(([source]) => `packages/core/${source}-tracked.ts`),
  ]
  const untracked = [
    ordinary,
    `${global}-untracked.ts`,
    // Checkout .gitignore rules may still filter files that have not been added to Git.
    ...rules
      .filter(([, , file]) => !file.endsWith('/.gitignore'))
      .map(([source]) => `packages/core/${source}-untracked.ts`),
  ]
  for (const file of tracked) write(dir, file, leak)
  write(dir, '.gitignore', '/packages/core/build/\n')
  git(dir, 'add', '.gitignore', ...tracked.filter((file) => file !== trackedBuild))
  git(dir, 'add', '-f', trackedBuild)
  for (const file of [...untracked, ignoredBuild]) write(dir, file, leak)
  for (const [source, owner, file] of rules) write(owner, file, `${source}-*.ts\n`)

  const home = join(tmp, 'ban-global-home')
  const xdg = join(tmp, 'ban-global-xdg')
  const exclusion = 'global-exclude-*.ts\n'
  write(home, 'excludes', exclusion)
  git(
    dir,
    'config',
    '--file',
    join(home, '.gitconfig'),
    'core.excludesFile',
    join(home, 'excludes'),
  )
  write(xdg, 'git/ignore', exclusion)

  const special = join(tmp, 'ban-checkout-paths')
  seedAppScopes(special)
  git(special, 'init', '-q')
  const newline = 'packages/core/line\nbreak.ts'
  write(special, newline, 'export const newlineProbe = "share-mcp"\n')
  git(special, 'add', '--', newline)

  write(tmp, 'ban-outside/source.ts', 'export const outsideProbe = "share-mcp"\n')
  const links = [
    ['tracked', 'packages/linked-dir', join(tmp, 'ban-outside')],
    ['untracked', 'packages/linked-file.ts', join(tmp, 'ban-outside/source.ts')],
  ].map(([kind, file, target]) => {
    const checkout = join(tmp, `ban-checkout-${kind}-link`)
    seedAppScopes(checkout)
    mkdirSync(join(checkout, 'packages'))
    git(checkout, 'init', '-q')
    symlinkSync(target, join(checkout, file))
    if (kind === 'tracked') git(checkout, 'add', '--', file)
    return { checkout, file, kind }
  })

  const raw = join(tmp, 'ban-checkout-raw-path')
  if (process.platform === 'linux') {
    seedAppScopes(raw)
    mkdirSync(join(raw, 'packages'))
    git(raw, 'init', '-q')
    const result = run(
      '/bin/bash',
      [
        '-c',
        `file="packages/"$'\\377'".ts"
printf 'share-mcp\\n' > "$file" && git add -- "$file"`,
      ],
      { cwd: raw, env },
    )
    assert.equal(result.code, 0, result.stderr)
  }

  for (const [tool, path] of scanners) {
    if (!path) {
      suite.skip(`banlist Git inventory fixtures (requires ${tool})`)
      continue
    }
    for (const [source, fixtureHome, configHome] of [
      ['core.excludesFile', home, home],
      ['XDG Git ignore', dir, xdg],
    ]) {
      suite.test(
        `banlist (${tool}) finds tracked and untracked leaks despite ${source} and local ignores`,
        () => {
          const result = runBan(
            dir,
            {
              PATH: path,
              HOME: fixtureHome,
              XDG_CONFIG_HOME: configHome,
              GIT_CONFIG_GLOBAL: undefined,
              RIPGREP_CONFIG_PATH: undefined,
            },
            false,
          )
          assert.equal(result.code, 1, result.stdout + result.stderr)
          assert.match(result.stderr, /BANLIST HIT: pattern \/share-mcp\/ under packages/)
          const missing = [...tracked, ...untracked].filter(
            (file) => !result.stdout.includes(`${file}:1:`),
          )
          assert.deepEqual(missing, [], result.stdout + result.stderr)
          assert.ok(!result.stdout.includes(ignoredBuild), result.stdout)
        },
      )
    }
    suite.test(`banlist (${tool}) scans a tracked filename containing a newline`, () => {
      const result = runBan(special, { PATH: path, RIPGREP_CONFIG_PATH: undefined }, false)
      assert.equal(result.code, 1, result.stdout + result.stderr)
      assert.match(result.stdout, /newlineProbe = "share-mcp"/)
      assert.match(result.stderr, /BANLIST HIT: pattern \/share-mcp\/ under packages/)
    })
    for (const { checkout, file, kind } of links) {
      suite.test(
        `banlist (${tool}) refuses a ${kind} checkout symlink instead of following it`,
        () => {
          const result = runBan(checkout, { PATH: path, RIPGREP_CONFIG_PATH: undefined }, false)
          assert.equal(result.code, 1, result.stdout + result.stderr)
          assert.ok(
            result.stderr.includes(`not a regular file in Git inventory: ${file}`),
            result.stderr,
          )
          assert.doesNotMatch(
            result.stdout + result.stderr,
            /outsideProbe|check-banned-strings: OK/,
          )
        },
      )
    }
    if (process.platform === 'linux')
      expect(
        `banlist (${tool}) refuses a non-UTF-8 tracked path instead of skipping it`,
        () => runBan(raw, { PATH: path, RIPGREP_CONFIG_PATH: undefined }),
        1,
        /non-UTF-8 path in Git inventory/,
        /check-banned-strings: OK/,
      )
  }
}

function scannerFixturePath(tmp: string, tool: string) {
  const executable = Bun.which(tool)
  if (!executable) return
  const git = Bun.which('git')
  assert.ok(git)
  const bin = join(tmp, `ban-${tool}-bin`)
  mkdirSync(bin)
  symlinkSync(executable, join(bin, tool))
  symlinkSync(git, join(bin, 'git'))
  symlinkSync('/bin/sh', join(bin, 'sh'))
  return bin
}

function checkBanlistGitDiscovery(
  tmp: string,
  scanners: ReadonlyArray<readonly [tool: string, path: string | undefined]>,
  expect: Expect,
  suite: SelfTestSuite,
) {
  const leakFile = 'packages/leak.ts'
  const leak = 'export const leak = "share-mcp"\n'
  const hit = /packages\/leak\.ts:1:.*\nBANLIST HIT: pattern \/share-mcp\/ under packages/
  const hitOrRefusal = new RegExp(`${hit.source}|cannot enumerate the Git inventory`)
  const clean = /check-banned-strings: OK/

  const emptyParent = join(tmp, 'ban-empty-inner-git')
  const emptyInner = join(emptyParent, 'child')
  seedAppScopes(emptyInner)
  git(emptyParent, 'init', '-q')
  write(emptyParent, '.gitignore', '/child/packages/leak.ts\n')
  write(emptyInner, leakFile, leak)
  git(emptyParent, 'add', '-f', '--', `child/${leakFile}`)
  mkdirSync(join(emptyInner, '.git'))
  expect(
    'banlist reports a tracked leak or refuses when an empty inner .git shadows a checkout',
    () => runBan(emptyInner, { RIPGREP_CONFIG_PATH: undefined }),
    1,
    hitOrRefusal,
    clean,
  )

  const parent = join(tmp, 'ban-parent-core-worktree')
  const child = join(parent, 'child')
  seedAppScopes(child)
  git(parent, 'init', '-q')
  git(parent, 'config', 'core.worktree', child)
  write(child, '.gitignore', `/${leakFile}\n`)
  write(child, leakFile, leak)
  git(child, 'add', '-f', '--', leakFile)
  expect(
    'banlist reports a force-added leak or refuses when parent core.worktree points at scan root',
    () => runBan(child, { RIPGREP_CONFIG_PATH: undefined }),
    1,
    hitOrRefusal,
    clean,
  )

  const redirected = join(tmp, 'ban-local-worktree')
  const sibling = join(tmp, 'ban-redirected-sibling')
  seedAppScopes(redirected)
  git(redirected, 'init', '-q')
  write(redirected, leakFile, leak)
  write(sibling, 'packages/clean.ts', 'export const clean = true\n')
  git(redirected, 'config', 'core.worktree', sibling)

  const outer = join(tmp, 'ban-foreign-gitfile-outer')
  const foreignChild = join(outer, 'child')
  const foreignSibling = join(tmp, 'ban-foreign-gitfile-sibling')
  seedAppScopes(foreignChild)
  git(outer, 'init', '-q')
  write(outer, '.gitignore', `/child/${leakFile}\n`)
  write(foreignChild, leakFile, leak)
  git(outer, 'add', '-f', '--', `child/${leakFile}`)
  mkdirSync(foreignSibling)
  git(foreignSibling, 'init', '-q')
  git(foreignSibling, 'config', 'core.worktree', foreignSibling)
  write(foreignChild, '.git', `gitdir: ${join(foreignSibling, '.git')}\n`)

  const ordinary = join(tmp, 'ban-ordinary-checkout')
  const subtreeName = 'subtree\n'
  const subtree = join(ordinary, subtreeName)
  seedAppScopes(ordinary)
  seedAppScopes(subtree)
  git(ordinary, 'init', '-q')
  write(subtree, '.gitignore', '/packages/*.ts\n')
  write(ordinary, '.gitignore', '/packages/*.ts\n')
  write(ordinary, 'packages/root-only.ts', leak)
  write(subtree, leakFile, leak)
  git(ordinary, 'add', '-f', '--', 'packages/root-only.ts', `${subtreeName}/${leakFile}`)

  const prefixChild = join(ordinary, 'child')
  seedAppScopes(prefixChild)
  write(prefixChild, 'packages/clean.ts', 'export const clean = true\n')
  git(ordinary, 'add', '--', 'child/packages/clean.ts')
  const prefixBin = join(tmp, 'ban-prefix-bin')
  const realGit = Bun.which('git')
  assert.ok(realGit)
  write(
    prefixBin,
    'git',
    `#!/bin/sh
case "$*" in
  *" rev-parse --show-prefix") printf 'other/\\n' ;;
  *) exec "\${0%/*}/real-git" "$@" ;;
esac
`,
  )
  chmodSync(join(prefixBin, 'git'), 0o755)
  symlinkSync(realGit, join(prefixBin, 'real-git'))

  const primary = repo(join(tmp, 'ban-primary-worktree'))
  const linked = join(tmp, 'ban-linked-worktree')
  git(primary, 'worktree', 'add', '-q', '--detach', linked)
  assert.ok(statSync(join(linked, '.git')).isFile())
  seedAppScopes(linked)
  write(linked, '.gitignore', '/packages/*.ts\n')
  write(linked, leakFile, leak)
  git(linked, 'add', '-f', '--', leakFile)
  // A walk either skips both ignored files or reports both; Git must report the tracked one.
  write(linked, 'packages/ignored.ts', leak)
  for (const [tool, path] of scanners) {
    if (!path) {
      suite.skip(`banlist Git ownership fixtures (requires ${tool})`)
      continue
    }
    const launch = (dir: string) => runBan(dir, { PATH: path, RIPGREP_CONFIG_PATH: undefined })
    for (const [source, scanRoot, gitTopLevel] of [
      ['local core.worktree', redirected, sibling],
      ['child .git file', foreignChild, foreignSibling],
    ]) {
      suite.test(`banlist (${tool}) refuses Git worktree ownership mismatch via ${source}`, () => {
        const result = launch(scanRoot)
        assert.equal(result.code, 1, result.stdout)
        assert.ok(
          result.stdout.includes(
            `Git worktree ${realpathSync(gitTopLevel)} does not own scan root ${realpathSync(scanRoot)}`,
          ),
          result.stdout,
        )
        assert.doesNotMatch(result.stdout, clean)
      })
    }
    expect(
      `banlist (${tool}) searches tracked files at an ordinary repository root`,
      () => launch(ordinary),
      1,
      /packages\/root-only\.ts:1:.*\nBANLIST HIT: pattern \/share-mcp\/ under packages/,
      /leak\.ts|check-banned-strings: OK/,
    )
    expect(
      `banlist (${tool}) searches tracked files within an ordinary repository subtree`,
      () => launch(subtree),
      1,
      hit,
      /packages\/root-only\.ts|check-banned-strings: OK/,
    )
    suite.test(`banlist (${tool}) refuses an inconsistent Git prefix for a subtree`, () => {
      const result = runBan(prefixChild, {
        PATH: `${prefixBin}:${path}`,
        RIPGREP_CONFIG_PATH: undefined,
      })
      assert.equal(result.code, 1, result.stdout)
      assert.ok(
        result.stdout.includes(
          `Git worktree ${realpathSync(ordinary)} does not own scan root ${realpathSync(prefixChild)} (Git prefix: other/)`,
        ),
        result.stdout,
      )
      assert.doesNotMatch(result.stdout, clean)
    })
    expect(
      `banlist (${tool}) searches tracked files in a linked worktree with a .git file`,
      () => launch(linked),
      1,
      hit,
      /packages\/ignored\.ts|check-banned-strings: OK/,
    )
  }

  // A staged removal under an ignore rule is not pushed: `--others` cannot see it,
  // so only `--with-tree=HEAD` keeps the banlist hit listed (go-silex/unkillable-kit#394).
  {
    const staged = join(tmp, 'ban-staged-removal')
    seedAppScopes(staged)
    git(staged, 'init', '-q')
    write(staged, '.gitignore', '/packages/ignored-leak.ts\n')
    write(staged, 'packages/ignored-leak.ts', leak)
    git(staged, 'add', '-f', '--', 'packages/ignored-leak.ts', '.gitignore')
    git(staged, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'plant ignored leak')
    // An ambient `GIT_DIR` names another repository; the HEAD probe must ask the Git the listing runs.
    const unborn = join(tmp, 'ban-staged-removal-unborn')
    git(tmp, 'init', '-q', unborn)
    for (const [tool, path] of scanners) {
      if (!path) {
        suite.skip(`banlist staged-removal fixture (requires ${tool})`)
        continue
      }
      expect(
        `banlist (${tool}) hits ignored leak while tracked`,
        () => runBan(staged, { PATH: path, RIPGREP_CONFIG_PATH: undefined }),
        1,
        /packages\/ignored-leak\.ts:1:.*\nBANLIST HIT: pattern \/share-mcp\/ under packages/,
      )
      git(staged, 'rm', '-q', '--cached', '--', 'packages/ignored-leak.ts')
      expect(
        `banlist (${tool}) hits ignored leak whose removal is only staged`,
        () => runBan(staged, { PATH: path, RIPGREP_CONFIG_PATH: undefined }),
        1,
        /packages\/ignored-leak\.ts:1:.*\nBANLIST HIT: pattern \/share-mcp\/ under packages/,
      )
      expect(
        `banlist (${tool}) probes HEAD in the listed checkout despite an ambient GIT_DIR`,
        () =>
          runBan(staged, {
            PATH: path,
            RIPGREP_CONFIG_PATH: undefined,
            GIT_DIR: join(unborn, '.git'),
          }),
        1,
        /packages\/ignored-leak\.ts:1:.*\nBANLIST HIT: pattern \/share-mcp\/ under packages/,
      )
      git(staged, 'add', '-f', '--', 'packages/ignored-leak.ts')
    }
  }

  const broken = join(tmp, 'ban-git-exit')
  seedAppScopes(broken)
  write(broken, 'packages/clean.ts', 'export const clean = true\n')
  expect(
    'banlist passes a clean non-Git walk',
    () => runBan(broken, { RIPGREP_CONFIG_PATH: undefined }),
    0,
    clean,
  )
  git(broken, 'init', '-q')
  write(broken, 'bin/git', '#!/bin/sh\nexit 42\n')
  chmodSync(join(broken, 'bin/git'), 0o755)
  expect(
    'banlist refuses when Git exits 42 rather than falling back to a clean walk',
    () =>
      runBan(broken, {
        PATH: `${join(broken, 'bin')}:${env.PATH}`,
        RIPGREP_CONFIG_PATH: undefined,
      }),
    1,
    /cannot enumerate the Git inventory/,
    clean,
  )
}

function checkBanlistEnclosingIndex(
  tmp: string,
  scanners: ReadonlyArray<readonly [tool: string, path: string | undefined]>,
  expect: Expect,
  suite: SelfTestSuite,
) {
  const leakFile = 'packages/leak.ts'
  function prepareChild(child: string) {
    seedAppScopes(child)
    write(child, '.gitignore', `/${leakFile}\n`)
    write(child, leakFile, 'export const leak = "share-mcp"\n')
  }

  const cases = [false, true].map((gitfile) => {
    const parent = join(tmp, gitfile ? 'ban-enclosing-gitfile' : 'ban-enclosing-nested-init')
    const child = join(parent, 'child')
    prepareChild(child)
    git(parent, 'init', '-q')
    // Index the file in the parent before giving the child a separate, empty index.
    git(parent, 'add', '-f', '--', `child/${leakFile}`)
    if (gitfile) {
      git(child, 'init', '-q', '--separate-git-dir', join(tmp, 'ban-enclosing-child-gitdir'))
      assert.ok(statSync(join(child, '.git')).isFile())
    } else {
      git(child, 'init', '-q')
    }
    return { parent, child, layout: gitfile ? 'redirected gitfile' : 'nested git init' }
  })

  const outer = join(tmp, 'ban-enclosing-outer')
  const middle = join(outer, 'Middle')
  const deepest = join(middle, 'Child')
  prepareChild(deepest)
  git(outer, 'init', '-q')
  git(outer, 'add', '-f', '--', `Middle/Child/${leakFile}`)
  git(middle, 'init', '-q')
  git(deepest, 'init', '-q')
  cases.push({ parent: outer, child: deepest, layout: 'an empty intermediate index' })

  const untrackedParent = join(tmp, 'ban-enclosing-untracked')
  const untrackedChild = join(untrackedParent, 'child')
  prepareChild(untrackedChild)
  git(untrackedParent, 'init', '-q')
  git(untrackedChild, 'init', '-q')

  const origin = repo(join(tmp, 'ban-submodule-origin'))
  const superproject = join(tmp, 'ban-superproject')
  const submodule = join(superproject, 'child')
  mkdirSync(superproject)
  git(superproject, 'init', '-q')
  git(
    superproject,
    '-c',
    'protocol.file.allow=always',
    'submodule',
    'add',
    '-q',
    '--',
    origin,
    'child',
  )
  prepareChild(submodule)

  const clean = /check-banned-strings: OK/
  for (const [tool, path] of scanners) {
    if (!path) {
      suite.skip(`banlist enclosing Git index fixtures (requires ${tool})`)
      continue
    }
    const launch = (dir: string) => runBan(dir, { PATH: path, RIPGREP_CONFIG_PATH: undefined })
    for (const { parent, child, layout } of cases) {
      suite.test(`banlist (${tool}) refuses enclosing indexed files behind ${layout}`, () => {
        const result = launch(child)
        assert.equal(result.code, 1, result.stdout)
        assert.ok(
          result.stdout.includes(
            `scan root is also tracked by an enclosing repository at ${realpathSync(parent)}`,
          ),
          result.stdout,
        )
        assert.doesNotMatch(result.stdout, clean)
      })
    }
    expect(
      `banlist (${tool}) accepts a nested repository untracked by its enclosing repository`,
      () => launch(untrackedChild),
      0,
      clean,
    )
    expect(
      `banlist (${tool}) accepts a submodule tracked only as a gitlink by its superproject`,
      () => launch(submodule),
      0,
      clean,
    )
  }
}

function checkBanlistMePaths(
  tmp: string,
  scanners: ReadonlyArray<readonly [tool: string, path: string | undefined]>,
  suite: SelfTestSuite,
) {
  const scope = 'apps/example-web/src'
  const leak = `${scope}/prefix.spec.ts:src.ts`
  const route = 'fetch("/api/me")\n'
  for (const tracked of [false, true]) {
    const mode = tracked ? 'tracked files' : 'a directory walk'
    const dir = join(tmp, tracked ? 'ban-tracked-me-paths' : 'ban-walk-me-paths')
    seedAppScopes(dir)
    mkdirSync(join(dir, 'packages'))
    write(dir, leak, route)
    for (const exempt of ['lib/auth.ts', 'route.spec.ts', 'route.test.tsx'])
      write(dir, `${scope}/${exempt}`, route)
    write(dir, `${scope}/comments.ts`, `  // ${route}  * ${route}`)
    if (tracked) {
      git(dir, 'init', '-q')
      git(dir, 'add', '--', scope)
    }
    for (const [tool, path] of scanners) {
      const name = `banlist (${tool}) checks actual /api/me filenames and exemptions in ${mode}`
      if (!path) {
        suite.skip(`${name} (requires ${tool})`)
        continue
      }
      suite.test(name, () => {
        const result = runBan(dir, { PATH: path, RIPGREP_CONFIG_PATH: undefined }, false)
        assert.equal(result.code, 1, result.stdout + result.stderr)
        assert.equal(result.stdout, `${leak}:1:${route}`, result.stderr)
        assert.match(result.stderr, /BANLIST HIT: \/api\/me /)
      })
    }
  }
}

function checkBanlistReplacements(
  tmp: string,
  scanners: ReadonlyArray<readonly [tool: string, path: string | undefined]>,
  suite: SelfTestSuite,
) {
  for (const [tool, path] of scanners) {
    if (!path) continue
    suite.test(`banlist (${tool}) skips an ignored replacement link but scans live files`, () => {
      const dir = join(tmp, `ban-ignored-link-${tool}`)
      seedAppScopes(dir)
      git(dir, 'init', '-q')
      write(dir, '.gitignore', '/packages/ignored.ts\n')
      write(dir, 'packages/ignored.ts', 'clean\n')
      write(dir, 'packages/target.txt', 'clean\n')
      git(dir, 'add', '-f', '--', '.gitignore', 'packages/ignored.ts', 'packages/target.txt')
      git(dir, 'commit', '-qm', 'seed')
      git(dir, 'rm', '-q', '--cached', '--', 'packages/ignored.ts')
      rmSync(join(dir, 'packages/ignored.ts'))
      symlinkSync('target.txt', join(dir, 'packages/ignored.ts'))
      write(dir, 'packages/live.ts', 'share-mcp\n')
      const result = runBan(dir, { PATH: path, RIPGREP_CONFIG_PATH: undefined })
      assert.equal(result.code, 1, result.stdout)
      assert.match(result.stdout, /BANLIST HIT: pattern \/share-mcp\/ under packages/)
      assert.doesNotMatch(result.stdout, /not a regular file/)
    })
    for (const staged of [false, true]) {
      for (const direction of ['file-to-directory', 'directory-to-file']) {
        suite.test(
          `banlist (${tool}) accepts ${direction}, staged=${staged}, and scans live files`,
          () => {
            const dir = join(tmp, `ban-replace-${tool}-${direction}-${staged}`)
            seedAppScopes(dir)
            git(dir, 'init', '-q')
            const old = direction === 'file-to-directory' ? 'packages/swap' : 'packages/swap/old.ts'
            write(dir, old, 'clean\n')
            git(dir, 'add', '--', old)
            git(dir, 'commit', '-qm', 'seed')
            rmSync(join(dir, 'packages/swap'), { recursive: true })
            const replacement =
              direction === 'file-to-directory' ? 'packages/swap/new.ts' : 'packages/swap'
            write(dir, replacement, 'share-mcp\n')
            if (staged) git(dir, 'add', '-A')
            const result = runBan(dir, { PATH: path, RIPGREP_CONFIG_PATH: undefined })
            assert.equal(result.code, 1, result.stdout)
            assert.match(result.stdout, /BANLIST HIT: pattern \/share-mcp\/ under packages/)
            assert.doesNotMatch(result.stdout, /not a regular file|not a directory/)
          },
        )
      }
    }
  }
}

function banlistCases(tmp: string, expect: Expect, suite: SelfTestSuite) {
  function writeRg(dir: string, file: string, script: string) {
    write(dir, file, `#!/bin/sh\n${script}\n`)
    chmodSync(join(dir, file), 0o755)
  }
  function rgFixture(name: string) {
    const dir = join(tmp, `ban-rg-${name}`)
    seedAppScopes(dir)
    mkdirSync(join(dir, 'packages'))
    return dir
  }
  checkBanlistCdpath(rgFixture('cdpath'), tmp, expect)

  const rgPath = scannerFixturePath(tmp, 'rg')
  const grepPath = scannerFixturePath(tmp, 'grep')
  const scanners = [
    ['rg', rgPath],
    ['grep', grepPath],
  ] as const
  checkBanlistTrackedFiles(tmp, scanners, expect, suite)
  checkBanlistGitDiscovery(tmp, scanners, expect, suite)
  checkBanlistEnclosingIndex(tmp, scanners, expect, suite)
  checkBanlistReplacements(tmp, scanners, suite)
  checkBanlistMePaths(tmp, scanners, suite)

  function checkConfiguredSearch(path: string | undefined) {
    if (!path) {
      suite.skip('banlist ignores suppressing and missing RIPGREP_CONFIG_PATH (requires rg)')
      return
    }
    const config = rgFixture('ignored-config')
    write(config, 'packages/config-probe.ts', 'export const leak = "share-mcp"\n')
    write(config, 'rg.conf', '--glob\n!**\n')
    for (const [source, file] of [
      ['a config excluding every file', 'rg.conf'],
      ['a missing config', 'absent.conf'],
    ])
      expect(
        `banlist ignores ${source} in RIPGREP_CONFIG_PATH`,
        () => runBan(config, { PATH: path, RIPGREP_CONFIG_PATH: file }),
        1,
        /packages\/config-probe\.ts:1:.*\nBANLIST HIT: pattern \/share-mcp\/ under packages/,
        /rg failed|check-banned-strings: OK/,
      )

    const tracked = rgFixture('tracked-max-count')
    write(tracked, 'packages/config-probe.ts', 'export const leak = "share-mcp"\n')
    write(tracked, 'rg.conf', '--max-count=0\n')
    git(tracked, 'init', '-q')
    git(tracked, 'add', '--', 'packages/config-probe.ts')
    expect(
      'banlist ignores a ripgrep config with --max-count=0 when searching tracked files',
      () => runBan(tracked, { PATH: path, RIPGREP_CONFIG_PATH: join(tracked, 'rg.conf') }),
      1,
      /packages\/config-probe\.ts:1:.*\nBANLIST HIT: pattern \/share-mcp\/ under packages/,
      /rg failed|check-banned-strings: OK/,
    )
  }
  checkConfiguredSearch(rgPath)

  for (const token of ['private_acl', 'SLUG_EXISTS', 'share-mcp']) {
    for (const test of [false, true]) {
      const dir = join(tmp, `ban-${token}${test ? '-test' : ''}`)
      seedAppScopes(dir)
      write(dir, `packages/core/leak${test ? '.test' : ''}.ts`, `export const leak = "${token}"\n`)
      expect(
        `banlist rejects ${token}${test ? ' in *.test.ts' : ''}`,
        () => runBan(dir),
        1,
        new RegExp(`BANLIST HIT: pattern /${token}/`),
      )
    }
  }
  const addedApp = join(tmp, 'ban-kit-app')
  seedAppScopes(addedApp)
  const policy = JSON.parse(readFileSync(join(root, zones), 'utf8'))
  policy.protected_prefixes.push('apps/example-cron/')
  write(addedApp, zones, JSON.stringify(policy, null, 2))
  mkdirSync(join(addedApp, 'packages'))
  write(addedApp, 'apps/example-cron/package.json', '{"name":"@kit/example-cron"}\n')
  write(addedApp, 'apps/example-cron/leak.ts', 'export const leak = "share-mcp"\n')
  expect(
    'banlist scans a kit app added to zero-edit-zones.json',
    () => runBan(addedApp),
    1,
    /BANLIST HIT: pattern \/share-mcp\/ under apps\/example-cron/,
  )
  const noZones = join(tmp, 'ban-no-zones')
  mkdirSync(join(noZones, 'packages'), { recursive: true })
  expect(
    'banlist refuses without zero-edit-zones.json',
    () => runBan(noZones),
    1,
    /check-banned-strings: cannot read the kit apps/,
  )

  const logical = rgFixture('root-logical')
  const logicalTarget = join(logical, 'target')
  seedAppScopes(logicalTarget)
  mkdirSync(join(logicalTarget, 'packages'))
  const physicalTarget = rgFixture('root-physical-target')
  write(physicalTarget, 'packages/leak.ts', 'share-mcp\n')
  mkdirSync(join(physicalTarget, 'sub'))
  mkdirSync(join(physicalTarget, 'entry'))
  // A physical cd preserves the symlink traversal before .. and reaches the dirty tree.
  symlinkSync(join(physicalTarget, 'sub'), join(logical, 'link'))
  symlinkSync(physicalTarget, join(physicalTarget, 'target'))
  symlinkSync(physicalTarget, join(physicalTarget, 'missing'))
  symlinkSync('sub', join(physicalTarget, 'link'))
  symlinkSync(join(physicalTarget, 'entry'), join(logical, 'cwd'))
  const runLogicalRoot = (dir: string, cwd = root) =>
    run(
      '/bin/bash',
      [
        '-c',
        'cd "$1" && shift && exec "$@"',
        'logical-root-test',
        cwd,
        process.execPath,
        ...gate.flags,
        ban,
      ],
      { cwd: root, env: { ...env, ZERO_EDIT_ROOT: dir, SHELLOPTS: undefined }, mergeOutput: true },
    )
  expect(
    'banlist scans the logical target of an absolute root containing symlink/..',
    () => runLogicalRoot(`${logical}/link/../target`),
    0,
    /check-banned-strings: OK/,
    /BANLIST HIT/,
  )
  expect(
    'banlist uses logical PWD for a relative root containing symlink/..',
    () => runLogicalRoot('../link/../target', join(logical, 'cwd')),
    0,
    /check-banned-strings: OK/,
    /BANLIST HIT/,
  )
  expect(
    'banlist refuses a nonexistent logical root even when the physical path exists',
    () => runLogicalRoot(`${logical}/link/../missing`),
    1,
    /check-banned-strings: cannot enter root:.*missing/,
    /BANLIST HIT|check-banned-strings: OK/,
  )
  expect(
    'banlist refuses a nonexistent directory canceled by .. even when the final root exists',
    () => runLogicalRoot(`${logical}/target/absent/../..`),
    1,
    /check-banned-strings: cannot enter root:.*absent/,
    /BANLIST HIT|check-banned-strings: OK/,
  )

  checkBanlistPhysicalMode(logical, logicalTarget, expect)
  checkBanlistPhysicalDefault(logicalTarget, expect)
  checkBanlistEntryAlias(physicalTarget, expect)

  const emptyPath = join(tmp, 'ban-empty-path')
  const emptyPathBin = join(tmp, 'ban-empty-path-bin')
  seedAppScopes(emptyPath)
  mkdirSync(emptyPathBin)
  symlinkSync('/bin/sh', join(emptyPathBin, 'sh'))
  symlinkSync('/bin/grep', join(emptyPathBin, 'grep'))
  symlinkSync(process.execPath, join(emptyPathBin, 'bun'))
  write(emptyPath, 'packages/core/leak.ts', 'export const leak = "SHARE-MCP"\n')
  writeRg(
    emptyPath,
    'rg',
    `case " $* " in
  *" share-mcp "*) exec /bin/grep -in share-mcp packages/core/leak.ts ;;
  *) exit 1 ;;
esac`,
  )
  expect(
    'banlist finds scan-root rg from a leading empty PATH entry',
    () => runBan(emptyPath, { PATH: `:${emptyPathBin}` }),
    1,
    /SHARE-MCP.*\nBANLIST HIT: pattern \/share-mcp\/ under packages/,
  )

  const dotDot = rgFixture('path-symlink-dotdot')
  mkdirSync(join(dotDot, 'target/sub'), { recursive: true })
  mkdirSync(join(dotDot, 'other'))
  symlinkSync('../target/sub', join(dotDot, 'other/link'))
  writeRg(
    dotDot,
    'target/rg',
    `case " $* " in
  *" share-mcp "*) printf 'selected target rg\\n' ;;
  *) exit 1 ;;
esac`,
  )
  writeRg(dotDot, 'other/rg', 'printf "wrong rg\\n" >&2; exit 2')
  expect(
    'banlist keeps symlink/.. semantics in a relative PATH entry',
    () => runBan(dotDot, { PATH: `other/link/..:${env.PATH}` }),
    1,
    /selected target rg\nBANLIST HIT: pattern \/share-mcp\/ under packages/,
  )
  writeRg(dotDot, 'rg', 'printf "root rg selected\\n" >&2; exit 2')
  suite.test('banlist searches the scan root when PATH is empty, but not when unset', () => {
    const empty = runBan(dotDot, { PATH: '' }, false)
    assert.equal(empty.code, 1)
    assert.match(empty.stderr, /root rg selected/)
    const unset = runBan(dotDot, { PATH: undefined }, false)
    assert.equal(unset.code, 0, unset.stderr)
    assert.equal(unset.stdout, 'check-banned-strings: OK\n')
  })

  function checkRawRoots() {
    const roots = join(tmp, 'ban-raw-root')
    const clean = join(roots, '\uFFFD')
    seedAppScopes(clean)
    mkdirSync(join(clean, 'packages'))
    const banPath = 'scripts/kit/check-banned-strings.ts'
    for (const file of [banPath, ...LOADER_FILES, 'scripts/kit/lib/physical-path.ts'])
      copy(clean, file)
    const rawRoots = run('/bin/bash', [
      '-c',
      `raw="$1/"$'\\377'
/bin/mkdir -p "$raw/packages" "$raw/config/kit" &&
/bin/cp "$2" "$raw/config/kit/zero-edit-zones.json" &&
/bin/cp -R "$3/scripts" "$3/apps" "$raw/" &&
/bin/ln -s "$raw" "$1/link" &&
printf '%s\\n' --glob '!**' > "$raw/rg.conf" &&
printf 'share-mcp\\n' > "$raw/packages/leak.ts"`,
      'raw-root-fixture',
      roots,
      join(clean, zones),
      clean,
    ])
    assert.equal(rawRoots.code, 0, rawRoots.stderr)
    const runRawRoot = (setup: string) =>
      run(
        '/bin/bash',
        [
          '-c',
          `raw="$1/"$'\\377'
entry="$3"
rgPath="$4"
grepPath="$5"
${setup}
shift 5
exec "$@" "$entry"`,
          'raw-root-test',
          roots,
          clean,
          ban,
          rgPath ?? '',
          grepPath ?? '',
          process.execPath,
          ...gate.flags,
        ],
        { cwd: root, env, mergeOutput: true },
      )
    expect(
      'banlist refuses raw ZERO_EDIT_ROOT instead of scanning the clean literal U+FFFD sibling',
      () => runRawRoot('export ZERO_EDIT_ROOT="$raw"'),
      1,
      /check-banned-strings: cannot enter root: non-UTF-8 path in ZERO_EDIT_ROOT/,
      /BANLIST HIT|check-banned-strings: OK/,
    )
    expect(
      'banlist refuses a UTF-8 root alias to a raw-byte directory',
      () => runBan(join(roots, 'link')),
      1,
      /check-banned-strings: cannot enter root: non-UTF-8 path in/,
      /BANLIST HIT|check-banned-strings: OK/,
    )
    expect(
      'banlist refuses a raw-byte physical cwd even with a UTF-8 root override',
      () => runRawRoot('cd "$raw" && export ZERO_EDIT_ROOT="$2"'),
      1,
      /check-banned-strings: cannot enter root: non-UTF-8 path in/,
      /BANLIST HIT|check-banned-strings: OK/,
    )
    expect(
      'banlist accepts a literal U+FFFD root and does not scan the raw-byte sibling',
      () => runBan(clean),
      0,
      /^check-banned-strings: OK\n$/,
    )
    expect(
      'banlist refuses raw script argv instead of running the literal U+FFFD sibling',
      () => runRawRoot(`export ZERO_EDIT_ROOT="$2"; entry="$raw/${banPath}"`),
      1,
      /check-banned-strings: .*non-UTF-8 path in script path/,
      /BANLIST HIT|check-banned-strings: OK/,
    )
    expect(
      'banlist refuses a script launched through a relative symlink to a raw-byte entry',
      () => runRawRoot(`cd "$1"; export ZERO_EDIT_ROOT="$2"; entry="./link/${banPath}"`),
      1,
      /check-banned-strings: .*non-UTF-8 path in \.\/link\//,
      /BANLIST HIT|check-banned-strings: OK/,
    )
    expect(
      'banlist accepts a script launched from a relative literal U+FFFD directory',
      () => runRawRoot(`cd "$1"; export ZERO_EDIT_ROOT="$2"; entry="./\${2##*/}/${banPath}"`),
      0,
      /^check-banned-strings: OK\n$/,
    )
    write(clean, 'packages/config-probe.ts', 'export const leak = "share-mcp"\n')
    const configHit =
      /packages\/config-probe\.ts:1:.*\nBANLIST HIT: pattern \/share-mcp\/ under packages/
    if (rgPath) {
      for (const [source, config] of [
        ['a raw path', '"$raw/rg.conf"'],
        ['a UTF-8 alias to a raw path', '../link/rg.conf'],
      ])
        expect(
          `banlist ignores ${source} in RIPGREP_CONFIG_PATH with rg`,
          () =>
            runRawRoot(`export PATH="$rgPath" ZERO_EDIT_ROOT="$2" RIPGREP_CONFIG_PATH=${config}`),
          1,
          configHit,
          /rg failed|non-UTF-8|check-banned-strings: OK/,
        )
    } else suite.skip('banlist ignores raw RIPGREP_CONFIG_PATH with rg (requires rg)')
    if (grepPath)
      expect(
        'banlist ignores raw RIPGREP_CONFIG_PATH when it falls back to grep',
        () =>
          runRawRoot(
            'export PATH="$grepPath" ZERO_EDIT_ROOT="$2" RIPGREP_CONFIG_PATH="$raw/rg.conf"',
          ),
        1,
        configHit,
        /grep failed|non-UTF-8|check-banned-strings: OK/,
      )
    else suite.skip('banlist ignores raw RIPGREP_CONFIG_PATH with grep (requires grep)')
  }

  if (process.platform === 'linux') {
    checkRawRoots()

    const raw = rgFixture('raw-path-\uFFFD')
    const replacement = join(raw, '�')
    const withoutTarget = join(raw, 'empty')
    const onlyGrep = join(raw, 'grep-only')
    writeRg(raw, 'valid/rg', 'printf "rg shim reached\\n" >&2; exit 1')
    writeRg(
      raw,
      '�/rg',
      `case " $* " in
  *" share-mcp "*) exec /bin/grep -in share-mcp packages/core/leak.ts ;;
  *) exit 1 ;;
esac`,
    )
    mkdirSync(withoutTarget)
    mkdirSync(onlyGrep)
    const fallback = join(raw, 'fallback')
    mkdirSync(fallback)
    symlinkSync('/bin/grep', join(fallback, 'grep'))
    write(raw, 'packages/core/leak.ts', 'export const leak = "SHARE-MCP"\n')

    const fixture = run('/bin/bash', [
      '-c',
      `raw="$1/"$'\\377'
empty="$2/"$'\\377'
grepOnly="$3/"$'\\377'
/bin/mkdir "$raw" "$empty" "$grepOnly" &&
/bin/cp "$4" "$raw/rg" &&
/bin/mkdir "$1/alias" &&
/bin/ln -s "$raw/rg" "$1/alias/rg" &&
/bin/ln -s /bin/grep "$grepOnly/grep" &&
/bin/ln -s loop "$empty/loop"`,
      'raw-path-fixture',
      raw,
      withoutTarget,
      onlyGrep,
      join(replacement, 'rg'),
    ])
    assert.equal(fixture.code, 0, fixture.stderr)
    const runRawPath = (entries: string, args = [ban]) =>
      run(
        '/bin/bash',
        [
          '-c',
          `export PATH="\${1//RAW/$'\\377'}"
shift
exec "$@"`,
          'raw-path-test',
          entries,
          process.execPath,
          ...gate.flags,
          ...args,
        ],
        { cwd: root, env: { ...env, ZERO_EDIT_ROOT: raw }, mergeOutput: true },
      )
    const valid = join(raw, 'valid')
    const rawBin = join(raw, 'RAW')
    const rawEmpty = join(withoutTarget, 'RAW')
    expect(
      'banlist refuses an executable rg in a raw-byte PATH instead of using a later rg',
      () => runRawPath(`RAW:${valid}`),
      1,
      /cannot launch rg from a non-UTF-8 PATH element/,
      /BANLIST HIT|check-banned-strings: OK/,
    )
    expect(
      'banlist refuses a UTF-8 executable alias to a raw-byte scanner',
      () => runBan(raw, { PATH: `alias:${valid}:${env.PATH}` }),
      1,
      /check-banned-strings: non-UTF-8 path in .*\/alias\/rg/,
      /BANLIST HIT|check-banned-strings: OK/,
    )
    suite.test('scanner lookup can skip a raw miss and distinguish a literal U+FFFD entry', () => {
      for (const [tool, entries, selected] of [
        ['grep', `empty/RAW:${fallback}`, join(fallback, 'grep')],
        ['rg', `${replacement}:${rawBin}:${valid}`, join(replacement, 'rg')],
      ]) {
        const result = runRawPath(entries, [
          '-e',
          `import { resolveTool } from './scripts/kit/lib/physical-path'
           console.log(resolveTool('${tool}', process.env.ZERO_EDIT_ROOT))`,
        ])
        assert.equal(result.code, 0, result.stdout)
        assert.equal(result.stdout, `${selected}\n`)
      }
    })
    expect(
      'banlist refuses inherited raw PATH after finding fallback grep',
      () => runRawPath(`empty/RAW:${fallback}`),
      1,
      /check-banned-strings: non-UTF-8 path in PATH/,
      /check-banned-strings: OK/,
    )
    expect(
      'banlist refuses inherited raw PATH before launching an absolute rg shim',
      () => runRawPath(`${rawEmpty}:${valid}`),
      1,
      /check-banned-strings: non-UTF-8 path in PATH/,
      /rg shim reached|check-banned-strings: OK/,
    )
    expect(
      'banlist enforces child PATH policy after selecting a literal U+FFFD entry',
      () => runRawPath(`${replacement}:${rawBin}:${valid}`),
      1,
      /check-banned-strings: non-UTF-8 path in PATH/,
      /BANLIST HIT|check-banned-strings: OK/,
    )
    expect(
      'banlist launches the literal U+FFFD scanner under a clean PATH',
      () => runRawPath(`${replacement}:${valid}`),
      1,
      /SHARE-MCP.*\nBANLIST HIT: pattern \/share-mcp\/ under packages/,
    )
    expect(
      'banlist refuses an executable grep in a raw-byte PATH instead of using later grep',
      () => runRawPath(`${join(onlyGrep, 'RAW')}:${fallback}`),
      1,
      /cannot launch grep from a non-UTF-8 PATH element/,
      /check-banned-strings: OK/,
    )
    expect(
      'banlist refuses an uninspectable raw PATH lookup before a usable scanner',
      () => runRawPath(`${rawEmpty}/loop:${valid}`),
      1,
      /cannot inspect non-UTF-8 PATH.*rg/,
      /check-banned-strings: OK/,
    )
  }

  const missingTemp = join(tmp, 'ban-missing-tmpdir')
  seedAppScopes(missingTemp)
  mkdirSync(join(missingTemp, 'packages'))
  expect(
    'banlist does not require TMPDIR to exist',
    () => runBan(missingTemp, { TMPDIR: join(missingTemp, 'absent') }),
    0,
    /^check-banned-strings: OK\n$/,
  )

  const scannedTemp = join(tmp, 'ban-scanned-tmpdir')
  seedAppScopes(scannedTemp)
  mkdirSync(join(scannedTemp, 'packages'))
  writeRg(
    scannedTemp,
    'bin/rg',
    `for entry in packages/*; do
  [ ! -e "$entry" ] || { printf 'unexpected scanned file: %s\\n' "$entry" >&2; exit 2; }
done
exit 1`,
  )
  expect(
    'banlist leaves the search tree unchanged when TMPDIR is scanned',
    () =>
      runBan(scannedTemp, { PATH: `${join(scannedTemp, 'bin')}:${env.PATH}`, TMPDIR: 'packages' }),
    0,
    /^check-banned-strings: OK\n$/,
  )

  const noShebang = rgFixture('no-shebang')
  write(
    noShebang,
    'bin/rg',
    `[[ "$*" == *share-mcp* ]] || exit 1
printf 'shell fallback ran\\n'
`,
  )
  chmodSync(join(noShebang, 'bin/rg'), 0o755)
  expect(
    'banlist refuses an executable rg with no shebang without interpreting it',
    () => runBan(noShebang, { PATH: `${join(noShebang, 'bin')}:${env.PATH}` }),
    1,
    /rg failed .*: .*ENOEXEC/,
    /shell fallback ran/,
  )

  const missingInterpreter = rgFixture('missing-interpreter')
  write(missingInterpreter, 'bin/rg', `#!${join(missingInterpreter, 'absent')}\n`)
  chmodSync(join(missingInterpreter, 'bin/rg'), 0o755)
  expect(
    'banlist refuses an rg whose interpreter does not exist',
    () => runBan(missingInterpreter, { PATH: `${join(missingInterpreter, 'bin')}:${env.PATH}` }),
    1,
    /rg failed .*: .*ENOENT/,
  )

  const lostPermission = rgFixture('lost-permission')
  writeRg(lostPermission, 'bin/rg', '/bin/chmod -x "$0"\nexit 1')
  expect(
    'banlist refuses when the selected rg loses execute permission',
    () => runBan(lostPermission, { PATH: `${join(lostPermission, 'bin')}:${env.PATH}` }),
    1,
    /rg failed .*: .*EACCES/,
  )

  const pathOrder = rgFixture('path-order')
  write(pathOrder, 'bin/rg', '#!/bin/sh\nexit 1\n')
  chmodSync(join(pathOrder, 'bin/rg'), 0o644)
  symlinkSync('/bin/sh', join(pathOrder, 'bin/sh'))
  symlinkSync('/bin/grep', join(pathOrder, 'bin/grep'))
  symlinkSync(process.execPath, join(pathOrder, 'bin/bun'))
  writeRg(pathOrder, 'later/rg', 'exit 1')
  const onlyFirst = join(pathOrder, 'bin')
  expect(
    'banlist refuses a non-executable rg rather than falling back to grep',
    () => runBan(pathOrder, { PATH: onlyFirst }),
    1,
    /rg failed .*: .*EACCES/,
  )
  expect(
    'banlist prefers a later executable rg to an earlier non-executable file',
    () => runBan(pathOrder, { PATH: `${onlyFirst}:${join(pathOrder, 'later')}` }),
    0,
    /^check-banned-strings: OK\n$/,
  )

  const noisyMiss = rgFixture('noisy-miss')
  writeRg(
    noisyMiss,
    'bin/rg',
    `case " $* " in
  *" share-mcp packages "*)
    printf 'stdout context\\n'
    printf 'warning: incomplete search\\n  detail\\n\\n' >&2
    ;;
esac
exit 1`,
  )
  suite.test('banlist refuses an rg no-match status with stderr and retains diagnostics', () => {
    const result = runBan(noisyMiss, { PATH: `${join(noisyMiss, 'bin')}:${env.PATH}` }, false)
    assert.equal(result.code, 1, result.stderr)
    assert.equal(result.stdout, 'stdout context\n')
    assert.match(
      result.stderr,
      /rg failed \(exit 1\) for \/share-mcp\/: warning: incomplete search\n {2}detail\n\ncheck-banned-strings: FAILED\n$/,
    )
  })

  const allowed = rgFixture('allowed-hit-with-warning')
  writeRg(
    allowed,
    'bin/rg',
    `case " $* " in
  *" /api/me "*)
    printf 'warning: incomplete /api/me search\\n' >&2
    printf 'apps/example-web/src/lib/auth.ts\\0001:/api/me'
    ;;
  *) exit 1 ;;
esac`,
  )
  suite.test('banlist refuses a warning beside an allowed unterminated /api/me hit', () => {
    const result = runBan(allowed, { PATH: `${join(allowed, 'bin')}:${env.PATH}` }, false)
    assert.equal(result.code, 1, result.stdout + result.stderr)
    assert.equal(result.stdout, '')
    assert.match(
      result.stderr,
      /rg failed \(exit 0\) for \/\/api\/me\/: warning: incomplete \/api\/me search\ncheck-banned-strings: FAILED\n$/,
    )
  })

  const largeCapture = join(tmp, 'ban-large-capture')
  seedAppScopes(largeCapture)
  mkdirSync(join(largeCapture, 'packages'))
  const ignored = `apps/example-web/src/page.ts\\0001:// /api/me ${'x'.repeat(1024)}`
  writeRg(
    largeCapture,
    'bin/rg',
    `case " $* " in
  *" /api/me "*)
    printf 'apps/example-web/src/first.ts\\0001:first /api/me\\n'
    n=0
    while [ "$n" -lt 1024 ]; do
      printf '${ignored}\\n'
      n=$((n + 1))
    done
    printf 'second /api/me\\n' >&2
    printf 'apps/example-web/src/third.ts\\0001:third /api/me\\n'
    ;;
  *) exit 1 ;;
esac`,
  )
  suite.test('banlist filters only hits and retains both search streams beyond 1 MiB', () => {
    const result = runBan(largeCapture, { PATH: `${join(largeCapture, 'bin')}:${env.PATH}` }, false)
    assert.equal(result.code, 1, result.stderr)
    assert.equal(
      result.stdout,
      'apps/example-web/src/first.ts:1:first /api/me\napps/example-web/src/third.ts:1:third /api/me\n',
    )
    assert.match(result.stderr, /rg failed \(exit 0\) for \/\/api\/me\/: second \/api\/me\n/)
    assert.match(result.stderr, /BANLIST HIT: \/api\/me /)
  })
}

function composeProofCases(tmp: string, suite: SelfTestSuite) {
  // ADR-0027 D6/D7: the real compose proof needs only Packages and catalog SQL.
  const dir = join(tmp, 'compose-proof')
  mkdirSync(join(dir, 'packages'), { recursive: true })
  for (const pkg of ['auth', 'core', 'db', 'types'])
    symlinkSync(join(root, 'packages', pkg), join(dir, 'packages', pkg), 'dir')
  mkdirSync(join(dir, 'node_modules/@types'), { recursive: true })
  for (const dep of ['@types/node', 'typescript'])
    symlinkSync(join(root, 'node_modules', dep), join(dir, 'node_modules', dep), 'dir')
  const catalog = 'config/kit/kit-schema-modules.json'
  const { sourceRoot } = readCatalog(join(root, catalog))
  const fixtureSql = 'kit-schema'
  write(
    dir,
    catalog,
    JSON.stringify({
      ...JSON.parse(readFileSync(join(root, catalog), 'utf8')),
      source_root: fixtureSql,
    }),
  )
  cpSync(join(root, sourceRoot), join(dir, fixtureSql), { recursive: true })
  const proof = () => bun(join(root, 'scripts/kit/extract-compose-proof.ts'), { EXTRACT_ROOT: dir })
  expect(suite, 'compose proof runs without any Kit Apps', proof, 0, /^extract-compose-proof: OK/m)
  write(dir, `${fixtureSql}/9999_drop_session.sql`, 'DROP TABLE session;\n')
  expect(
    suite,
    'compose proof still rejects a broken catalog composition without any Kit Apps',
    proof,
    1,
    /extract-compose-proof: runtime proof failed[\s\S]*error: expected Better Auth signup 200, got 500/,
  )
}

function mixedOmissionCases(tmp: string, suite: SelfTestSuite) {
  const dir = repo(join(tmp, 'mixed-omissions'), 'acme/product-consumer')
  const omitted = ['example-web', 'starter-api']
  const policy = JSON.parse(readFileSync(join(dir, zones), 'utf8'))
  policy.omittable_apps = [...omitted, 'mcp-example', 'starter-web']
  write(dir, zones, JSON.stringify(policy))
  write(dir, 'packages/core/tsconfig.json', '{"extends":"../config/tsconfig.base.json"}')
  write(dir, 'docs/kit/architecture/adr/0002-session-hmac-interim-vs-better-auth.md', '# Fixture\n')
  for (const file of ['scripts/kit/check-banned-strings.ts', 'config/kit/bunfig.gates.toml'])
    copy(dir, file)
  write(dir, 'scripts/kit/extract-residency.ts', "console.log('fixture residency ran')\n")
  write(dir, 'scripts/kit/extract-compose-proof.ts', "console.log('fixture compose proof ran')\n")
  git(dir, 'add', '.')
  git(dir, 'commit', '-qm', 'Kit fixture')
  declareOmission(dir, git(dir, 'rev-parse', 'HEAD'), omitted)
  git(dir, 'add', '-A')
  git(dir, 'commit', '-qm', 'Product omits example-web and starter-api')

  suite.test('dry-run skips omitted proofs and completes the remaining gates', () => {
    const result = runGate(dir)
    assert.equal(result.code, 0, result.stdout)
    for (const line of [
      'extract-dry-run: skipped starter schema check for omitted Kit App starter-api',
      'extract-dry-run: skipped import proof for omitted Kit App example-web',
      'extract-dry-run: skipped Package orphan scan with omitted Kit Apps example-web, starter-api',
      'fixture residency ran',
      'fixture compose proof ran',
      'extract-dry-run: OK (mode=product)',
    ])
      assert.ok(result.stdout.split('\n').includes(line), result.stdout)
  })

  const check = expect.bind(null, suite)
  const imports = join(dir, 'apps/mcp-example/imports.ts')
  rmSync(imports)
  check(
    'dry-run still rejects a bad carried import proof in a Product with omissions',
    () => runGate(dir),
    1,
    /mcp-example must import @kit\/mcp/,
  )
  write(dir, 'apps/mcp-example/imports.ts', "import '@kit/mcp'\n")
  const manifest = join(dir, 'apps/starter-web/package.json')
  const manifestText = readFileSync(manifest, 'utf8')
  rmSync(manifest)
  check(
    'dry-run still requires a carried App manifest in a Product with omissions',
    () => runGate(dir),
    1,
    /starter-web.*apps\/starter-web\/package\.json/,
  )
  writeFileSync(manifest, manifestText)

  suite.test(
    'banlist skips omitted App scopes, not carried App, Package or Product R2 rules',
    () => {
      const clean = runBan(dir)
      assert.equal(clean.code, 0, clean.stdout)
      for (const app of omitted)
        assert.match(
          clean.stdout,
          new RegExp(`^check-banned-strings: skipped .* omitted Kit App ${app}$`, 'm'),
        )
      write(dir, 'apps/mcp-example/leak.ts', 'export const leak = "share-mcp"\n')
      write(dir, 'apps/example-api/src/routes/probe.ts', 'schema.loose()\n')
      write(dir, 'packages/core/leak.ts', 'export const leak = "private_acl"\n')
      write(dir, 'apps/acme-api/leak.ts', 'joinObjectKey("share")\n')
      const dirty = runBan(dir)
      assert.equal(dirty.code, 1, dirty.stdout)
      assert.match(dirty.stdout, /BANLIST HIT: pattern \/share-mcp\/ under apps\/mcp-example/)
      assert.match(dirty.stdout, /BANLIST HIT: \.loose\(\) under apps\/example-api\/src\/routes/)
      assert.match(dirty.stdout, /BANLIST HIT: pattern \/private_acl\/ under packages/)
      assert.match(dirty.stdout, /BANLIST HIT: R2 share\/ prefix in code/)
    },
  )

  suite.test('loader counts an ignored HEAD-held output after its index removal', () => {
    const output = 'apps/starter-api/dist/output.js'
    write(dir, '.gitignore', '/apps/starter-api/dist/\n')
    write(dir, output, 'fixture\n')
    git(dir, 'add', '-f', '--', '.gitignore', output)
    git(dir, 'commit', '-qm', 'track ignored output')
    git(dir, 'rm', '-q', '--cached', '--', output)
    assert.throws(
      () => loadKitApps(dir, env),
      /starter-api: declared omitted but present: apps\/starter-api\/dist\/output\.js/,
    )
  })
}

await lifecycleFixtures(import.meta.path, root, 'CP-EXTRACT self-test', (tmp, suite) => {
  const check = expect.bind(null, suite)
  console.log('== CP-EXTRACT self-test ==')
  suite.test('lifecycle TypeScript commands require the configured Bun launcher', () => {
    for (const name of [
      'create-product',
      'create-product-templates',
      'dogfood-zero-edit',
      'extract-dry-run',
      'kit-schema-sync',
      'kit-upgrade',
      'smoke-create-product',
      'test-create-product-identity',
      'test-create-product-identity-commit',
      'test-create-product-preflight',
      'test-create-product-templates',
      'test-dogfood-zero-edit',
      'test-extract-dry-run',
      'test-kit-schema-sync',
      'test-kit-upgrade',
      'test-product-dependabot',
    ]) {
      assert.equal(statSync(join(root, `scripts/kit/${name}.ts`)).mode & 0o111, 0, name)
    }
  })
  const kit = identityCases(tmp, check)
  inventoryCases(tmp, kit, check)
  changelogCases(tmp, check)
  mixedOmissionCases(tmp, suite)
  composeProofCases(tmp, suite)
  banlistCases(tmp, check, suite)
})
