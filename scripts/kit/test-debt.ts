import './lib/hermetic-git-preload'

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { hermeticGitEnv } from './lib/hermetic-git'
import { declareOmission } from './lib/omission-fixture.ts'
import { createSuite, run, tempDir } from './lib/self-test'

const scanner = resolve(import.meta.dir, 'check-debt.ts')
assert.ok(existsSync(scanner), `missing ${scanner}`)
const bun = process.execPath
const gitEnv = hermeticGitEnv()
const suite = createSuite('CP-DEBT')

type UntaggedMode = 'fail' | 'warn'
type ExpiryMode = 'off' | 'fail' | 'warn'

function scan(
  name: string,
  expected: number,
  root: string,
  untagged: UntaggedMode | undefined,
  expiry: ExpiryMode,
  marker: RegExp,
  options: { forbidden?: RegExp; path?: string } = {},
) {
  suite.test(name, () => {
    const env: NodeJS.ProcessEnv = { ...gitEnv, DEBT_ROOT: root, DEBT_EXPIRY_MODE: expiry }
    if (untagged === undefined) delete env.DEBT_UNTAGGED_MODE
    else {
      env.DEBT_UNTAGGED_MODE = untagged
      env.DEBT_EXPIRY_MONTHS = '6'
    }
    const args = ['run', scanner]
    // Change PATH after the output-merging shell launches; Git may be deliberately absent.
    const { code, stdout } = options.path
      ? run('env', [`PATH=${options.path}`, bun, ...args], { env, mergeOutput: true })
      : run(bun, args, { env, mergeOutput: true })
    assert.equal(code, expected, stdout)
    assert.match(stdout, marker)
    if (options.forbidden) assert.doesNotMatch(stdout, options.forbidden)
    const clean = stdout.includes('check-debt: clean')
    const warnOnly = stdout.includes('warn only')
    assert.equal(clean || warnOnly, code === 0, stdout)
    assert.equal(clean && warnOnly, false, stdout)
  })
}

function seedClean(fixtureRoot: string) {
  mkdirSync(join(fixtureRoot, 'packages/core/src'), { recursive: true })
  mkdirSync(join(fixtureRoot, 'apps/example-api/src'), { recursive: true })
  writeFileSync(
    join(fixtureRoot, 'packages/core/src/ok.ts'),
    'export const ok = 1\n// no suppressions\n',
  )
  writeFileSync(join(fixtureRoot, 'apps/example-api/src/ok.ts'), 'export const api = 1\n')
  mkdirSync(join(fixtureRoot, 'config/kit'), { recursive: true })
  writeFileSync(
    join(fixtureRoot, 'config/kit/zero-edit-zones.json'),
    '{"version":1,"protected_prefixes":["apps/example-api/"],"omittable_apps":[]}\n',
  )
  writeFileSync(join(fixtureRoot, 'apps/example-api/package.json'), '{"name":"example-api"}\n')
  return fixtureRoot
}

function coreFixture(fixtureRoot: string, file: string, content: string) {
  writeFileSync(join(fixtureRoot, 'packages/core/src', file), `${content}\n`)
}

function seedUntagged(root: string) {
  coreFixture(
    seedClean(root),
    'bad.ts',
    '// biome-ignore lint/suspicious/noExplicitAny: missing debt tag\nexport const x: any = 1',
  )
  return root
}

function seedDebt(root: string, marker: string) {
  coreFixture(seedClean(root), 'debt.ts', `${marker}\nexport const x: any = 1`)
  return root
}

function git(root: string, args: string[], env = gitEnv) {
  const { code, stdout, stderr } = run('git', ['-C', root, ...args], { env })
  assert.equal(code, 0, stdout + stderr)
  return stdout.trim()
}

function commitTree(root: string, message: string, date?: string) {
  git(root, ['init', '-q'])
  git(root, ['add', '-A'])
  const env = date ? { ...gitEnv, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : gitEnv
  git(
    root,
    [
      '-c',
      'user.name=CP-DEBT',
      '-c',
      'user.email=cp-debt@test.local',
      'commit',
      '-q',
      '-m',
      message,
    ],
    env,
  )
}

function seedOld(root: string, marker: string) {
  commitTree(seedDebt(root, marker), 'old debt', '2020-01-15T12:00:00 +0000')
  return root
}

function fakeGit(dir: string, script: string) {
  mkdirSync(dir)
  writeFileSync(join(dir, 'git'), `#!/bin/sh\n${script}\n`, { mode: 0o755 })
  return dir
}

function seedCeiling(root: string, max: number, ...slugs: string[]) {
  seedClean(root)
  writeFileSync(
    join(root, 'config/kit/debt-ceilings.json'),
    `{ "version": 1, "families": [ { "prefix": "cog-", "max": ${max} } ] }\n`,
  )
  for (const [index, slug] of slugs.entries()) {
    const i = index + 1
    coreFixture(
      root,
      `cog-${i}.ts`,
      `// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: spec — DEBT:${slug}\nexport const cog${i} = ${i}`,
    )
  }
  return root
}

function writeFixtureFile(root: string, rel: string, content: string) {
  const abs = join(root, rel)
  mkdirSync(resolve(abs, '..'), { recursive: true })
  writeFileSync(abs, `${content}\n`)
}

function checkScriptsKitBypass(base: (name: string) => string) {
  const kitCog = seedCeiling(base('kit-untagged-cog'), 1, 'cog-gate')
  writeFixtureFile(
    kitCog,
    'scripts/kit/helper.ts',
    '// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: untagged bypass\nexport const f = () => 1',
  )
  scan(
    'scripts/kit untagged cognitive complexity fails untagged and ceiling',
    1,
    kitCog,
    'fail',
    'off',
    /FAIL: cog- ceiling 1, found 2:[\s\S]*scripts\/kit\/helper\.ts:1:[\s\S]*FAIL: 1 untagged suppression[\s\S]*scripts\/kit\/helper\.ts:1:/,
  )
  scan(
    'scripts/kit untagged cognitive complexity still fails ceiling in warn mode',
    1,
    kitCog,
    'warn',
    'off',
    /FAIL: cog- ceiling 1, found 2:[\s\S]*scripts\/kit\/helper\.ts:1:/,
  )

  const kitOtherSlug = seedCeiling(base('kit-non-cog-slug'), 1, 'cog-gate')
  writeFixtureFile(
    kitOtherSlug,
    'scripts/kit/sneaky.ts',
    '// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: wrong family — DEBT:not-cog\nexport const g = () => 1',
  )
  scan(
    'non-cog slug on cognitive complexity still counts against cog- ceiling',
    1,
    kitOtherSlug,
    'fail',
    'off',
    /FAIL: cog- ceiling 1, found 2:[\s\S]*scripts\/kit\/sneaky\.ts:1:/,
  )

  for (const [name, selectors, counted] of [
    ['later', 'lint/a/b lint/complexity/noExcessiveCognitiveComplexity', true],
    ['colon-value', 'lint/a/b(x: y) lint/complexity/noExcessiveCognitiveComplexity', true],
    ['blanket', 'lint/a/b lint/complexity', true],
    ['lint-value', "lint/a/b(settings['enable lint output'])", false],
  ] as const) {
    const root = seedCeiling(base(`kit-selector-${name}`), 1, 'cog-gate')
    writeFixtureFile(
      root,
      'scripts/kit/selectors.ts',
      `// biome-ignore ${selectors}: spec — DEBT:not-cog\nexport const h = 1`,
    )
    scan(
      `${name} selector ${counted ? 'counts' : 'does not count'} against cog- ceiling`,
      counted ? 1 : 0,
      root,
      'fail',
      'off',
      counted
        ? /FAIL: cog- ceiling 1, found 2:[\s\S]*scripts\/kit\/selectors\.ts:1:/
        : /check-debt: clean/,
    )
  }

  const kitRange = seedCeiling(base('kit-range'), 1)
  writeFixtureFile(
    kitRange,
    'scripts/kit/range.ts',
    [
      '// biome-ignore-start lint/complexity/noExcessiveCognitiveComplexity: range — DEBT:cog-range',
      'export const r = () => 1',
      '// biome-ignore-end lint/complexity/noExcessiveCognitiveComplexity: range',
    ].join('\n'),
  )
  scan('a suppression range counts once', 0, kitRange, 'fail', 'off', /check-debt: clean/)

  const kitAny = seedClean(base('kit-untagged-any'))
  writeFixtureFile(
    kitAny,
    'scripts/kit/any.ts',
    '// biome-ignore lint/suspicious/noExplicitAny: missing tag\nexport const a: any = 1',
  )
  scan(
    'scripts/kit untagged non-ceiling suppression fails',
    1,
    kitAny,
    'fail',
    'off',
    /FAIL: 1 untagged suppression[\s\S]*scripts\/kit\/any\.ts:1:/,
  )

  const productAny = seedClean(base('product-scripts-any'))
  writeFixtureFile(
    productAny,
    'scripts/product/local.ts',
    '// biome-ignore lint/suspicious/noExplicitAny: product script\nexport const p: any = 1',
  )
  scan(
    'scripts/product non-ceiling ignore is outside SCAN_ROOTS',
    0,
    productAny,
    'fail',
    'off',
    /clean/,
  )

  const productCog = seedCeiling(base('product-scripts-cog'), 1, 'cog-gate')
  writeFixtureFile(
    productCog,
    'scripts/product/complex.ts',
    '// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: product script\nexport const p = () => 1',
  )
  scan(
    'scripts/product untagged cognitive complexity still counts against cog- ceiling',
    1,
    productCog,
    'fail',
    'off',
    /FAIL: cog- ceiling 1, found 2:[\s\S]*scripts\/product\/complex\.ts:1:/,
    { forbidden: /untagged suppression/ },
  )

  const kitStrings = seedCeiling(base('kit-strings-and-jsdoc'), 1, 'cog-gate')
  writeFixtureFile(
    kitStrings,
    'scripts/kit/fixture-like.ts',
    [
      '/** * Scans scripts/kit/ for biome-ignore and @ts-ignore markers. */',
      "export const a = '// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: literal'",
      'export const b = `// @ts-ignore literal`',
    ].join('\n'),
  )
  scan(
    'scripts/kit string literals and JSDoc prose do not trigger suppressions or ceiling',
    0,
    kitStrings,
    'fail',
    'off',
    /ceiling cog- 1[\s\S]*check-debt: clean/,
  )

  const tripleSlash = seedClean(base('triple-slash'))
  writeFixtureFile(
    tripleSlash,
    'scripts/kit/bad.ts',
    '/// @ts-ignore untagged\nexport const w = 1\n',
  )
  scan('triple-slash @ts-ignore fails', 1, tripleSlash, 'fail', 'off', /scripts\/kit\/bad\.ts/)

  const unparsable = seedClean(base('unparsable-marker'))
  writeFixtureFile(
    unparsable,
    'scripts/kit/broken.ts',
    '// @ts-ignore untagged\nexport const = 1\n',
  )
  scan(
    'an unparsable file with a marker fails instead of passing as clean',
    1,
    unparsable,
    'fail',
    'off',
    /cannot parse scripts\/kit\/broken\.ts/,
  )
}

function checkMixedOmission(root: string) {
  seedCeiling(root, 2)
  writeFileSync(
    join(root, 'config/kit/zero-edit-zones.json'),
    '{"version":1,"protected_prefixes":["apps/example-api/","apps/starter-web/"],"omittable_apps":["starter-web"]}\n',
  )
  writeFileSync(join(root, 'package.json'), '{}\n')
  const omitted = join(root, 'apps/starter-web')
  mkdirSync(omitted, { recursive: true })
  writeFileSync(join(omitted, 'package.json'), '{"name":"starter-web"}\n')
  const debt = '// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: spec — DEBT:'
  writeFileSync(join(omitted, 'one.ts'), `\n${debt}cog-omitted\n// @ts-ignore untagged\n`)
  writeFileSync(join(omitted, 'not-source.txt'), `${debt}cog-text\n`)
  writeFileSync(join(root, 'apps/example-api/carried.ts'), `${debt}cog-carried\n`)
  commitTree(root, 'Kit fixture', '2020-01-15T12:00:00 +0000')
  scan('Kit ceiling includes both Apps', 0, root, 'warn', 'off', /ceiling cog- 2/)
  declareOmission(root, git(root, ['rev-parse', 'HEAD']), ['starter-web'])
  commitTree(root, 'Product omits starter-web')
  scan(
    'Product ceiling retains inherited marker without live suppression findings',
    0,
    root,
    'fail',
    'off',
    /ceiling cog- 2/,
  )

  scan(
    'omission preserves ceiling and live expiry applies only to carried App',
    1,
    root,
    'fail',
    'fail',
    /omitted Kit App starter-web[\s\S]*ceiling cog- 2[\s\S]*FAIL: 1 stale DEBT marker[\s\S]*apps\/example-api\/carried.ts:1:/,
    { forbidden: /untagged suppression|apps\/starter-web\/one.ts/ },
  )
  writeFileSync(join(root, 'apps/example-api/bad.ts'), '// @ts-ignore untagged\n')
  scan(
    'live untagged suppression still fails in a carried App',
    1,
    root,
    'fail',
    'off',
    /FAIL: 1 untagged suppression[\s\S]*apps\/example-api\/bad.ts:1:/,
  )
  writeFileSync(join(root, 'apps/example-api/extra.js'), `${debt}cog-extra\n`)
  scan(
    'ceiling overflow locates historical marker at its inherited path and line',
    1,
    root,
    'warn',
    'off',
    /ceiling 2, found 3:[\s\S]*apps\/starter-web\/one.ts:2: DEBT:cog-omitted/,
  )
}

console.log('== CP-DEBT self-test ==')
const tmp = tempDir('cp-debt-')
const fixture = (name: string) => join(tmp, name)
try {
  const gitFailure = fakeGit(
    fixture('git-128'),
    "printf '%s\\n' 'fatal: injected Git failure' >&2\nexit 128",
  )
  const gitEmptyFailure = fakeGit(fixture('git-128-empty'), 'exit 128')
  const gitMalformed = fakeGit(fixture('git-malformed'), "printf '%s\\n' not-a-date\nexit 0")
  const gitMissing = fixture('git-missing')
  mkdirSync(gitMissing)

  scan('clean tree', 0, seedClean(fixture('clean')), 'fail', 'off', /check-debt: clean/)
  scan('untagged fail', 1, seedUntagged(fixture('untagged')), 'fail', 'off', /untagged/)
  scan(
    'untagged default',
    1,
    seedUntagged(fixture('untagged-default')),
    undefined,
    'off',
    /untagged/,
  )
  scan(
    'untagged warn',
    0,
    seedUntagged(fixture('untagged-warn')),
    'warn',
    'off',
    /1 untagged, 0 stale/,
  )

  const tagged = seedClean(fixture('tagged'))
  coreFixture(
    tagged,
    'tagged.ts',
    '// biome-ignore lint/suspicious/noExplicitAny: intentional — DEBT:demo-any #1\nexport const x: any = 1', // qualified-refs:ignore — fixture data
  )
  scan('tagged DEBT', 0, tagged, 'fail', 'off', /clean/)

  const expectTagged = seedClean(fixture('tse'))
  coreFixture(
    expectTagged,
    'ts.ts',
    '// @ts-expect-error legacy — DEBT:legacy-binding\nexport const y = 1 as never',
  )
  scan('ts-expect-error tagged', 0, expectTagged, 'fail', 'off', /clean/)

  const expectUntagged = seedClean(fixture('tse-bad'))
  coreFixture(
    expectUntagged,
    'bad-ts.ts',
    '// @ts-expect-error no tag\nexport const z = 1 as never',
  )
  scan('ts-expect-error untagged', 1, expectUntagged, 'fail', 'off', /untagged/)

  const ignoreUntagged = seedClean(fixture('tsi-bad'))
  coreFixture(ignoreUntagged, 'bad-tsi.ts', '// @ts-ignore no tag\nexport const w = 1 as never')
  scan('ts-ignore untagged', 1, ignoreUntagged, 'fail', 'off', /untagged/)

  const stale = '// biome-ignore lint/suspicious/noExplicitAny: old — DEBT:stale-demo'
  scan('stale expiry fail', 1, seedOld(fixture('stale-fail'), stale), 'fail', 'fail', /stale/)
  scan(
    'stale expiry warn',
    0,
    seedOld(fixture('stale-warn'), stale),
    'fail',
    'warn',
    /0 untagged, 1 stale/,
  )
  const pinned = seedOld(fixture('stale-pin'), `${stale} #42`) // qualified-refs:ignore — fixture data
  scan('stale with pin exempt', 0, pinned, 'fail', 'fail', /clean/, { path: gitFailure })
  const falsePin = seedOld(
    fixture('false-pin'),
    '// biome-ignore lint/suspicious/noExplicitAny: color #333 — DEBT:stale-demo', // qualified-refs:ignore — fixture data
  )
  scan('mid-reason hash does not pin', 1, falsePin, 'fail', 'fail', /stale/)

  const untracked = seedClean(fixture('untracked'))
  commitTree(untracked, 'initial tree')
  seedDebt(untracked, '// biome-ignore lint/suspicious/noExplicitAny: untracked — DEBT:no-git-demo')
  scan('untracked file not stale', 0, untracked, 'fail', 'fail', /clean/)

  const noGit = seedDebt(
    fixture('no-git'),
    '// biome-ignore lint/suspicious/noExplicitAny: no repository — DEBT:no-git-demo',
  )
  scan(
    'non-repository Git failure',
    1,
    noGit,
    'fail',
    'fail',
    /Git failure.*packages\/core\/src\/debt.ts/,
  )
  scan('expiry off skips Git', 0, noGit, 'fail', 'off', /clean/)

  const missing = seedOld(
    fixture('missing-git'),
    '// biome-ignore lint/suspicious/noExplicitAny: old — DEBT:missing-git',
  )
  scan(
    'missing Git executable',
    1,
    missing,
    'fail',
    'warn',
    /Git failure for packages\/core\/src\/debt.ts: .*git/,
    { path: gitMissing },
  )
  const failing = seedOld(
    fixture('git-128'),
    '// biome-ignore lint/suspicious/noExplicitAny: old — DEBT:git-128',
  )
  scan(
    'Git status failure stderr',
    1,
    failing,
    'fail',
    'fail',
    /Git failure.*packages\/core\/src\/debt.ts.*fatal: injected Git failure/,
    { path: gitFailure },
  )
  scan(
    'Git status failure fallback',
    1,
    failing,
    'fail',
    'fail',
    /Git failure.*packages\/core\/src\/debt.ts.*status 128/,
    { path: gitEmptyFailure },
  )
  const malformed = seedOld(
    fixture('git-malformed'),
    '// biome-ignore lint/suspicious/noExplicitAny: old — DEBT:git-malformed',
  )
  scan(
    'malformed Git date',
    1,
    malformed,
    'fail',
    'fail',
    /Git failure.*packages\/core\/src\/debt.ts.*invalid date/,
    { path: gitMalformed },
  )
  scan(
    'no eligible debt skips Git',
    0,
    seedClean(fixture('no-eligible-debt')),
    'fail',
    'fail',
    /clean/,
    {
      path: gitFailure,
    },
  )

  scan(
    'ceiling +1',
    1,
    seedCeiling(fixture('ceil-over'), 1, 'cog-gate', 'cog-ui'),
    'fail',
    'off',
    /cog-ui/,
  )
  scan(
    'ceiling -1',
    1,
    seedCeiling(fixture('ceil-under'), 2, 'cog-gate'),
    'fail',
    'off',
    /lower the ceiling to 1/,
  )
  const missingCeiling = seedClean(fixture('ceil-missing'))
  const slug = 'cog-gate'
  coreFixture(
    missingCeiling,
    'cog.ts',
    `// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: spec — DEBT:${slug}\nexport const cog = 1`,
  )
  const badCeiling = seedClean(fixture('ceil-bad'))
  writeFileSync(join(badCeiling, 'config/kit/debt-ceilings.json'), '{')
  checkScriptsKitBypass(fixture)
  checkMixedOmission(fixture('mixed-omission'))
  scan('ceiling file missing', 1, missingCeiling, 'fail', 'off', /debt-ceilings.json/)
  scan('ceiling file malformed', 1, badCeiling, 'fail', 'off', /not a families list/)
  await suite.finish()
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
