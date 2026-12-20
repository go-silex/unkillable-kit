import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createGateLaunch } from './lib/gate-launch'
import { createSuite, run, tempDir } from './lib/self-test'

const kitRoot = resolve(import.meta.dirname, '../..')
const scanner = join(kitRoot, 'scripts/kit/check-release-age-excludes.ts')
const { flags } = createGateLaunch(kitRoot, scanner)
const suite = createSuite('Release-age exemptions')
const tmp = tempDir('release-age-excludes.')
const config = join(tmp, 'bunfig.toml')

function check(name: string, code: number, marker: string) {
  suite.test(name, () => {
    const result = run(
      'bun',
      [
        ...flags,
        '-e',
        `
      const { checkReleaseAgeExcludes } = await import(process.env.FIXTURE_SCANNER)
      checkReleaseAgeExcludes(process.env.FIXTURE_ROOT)
    `,
      ],
      { env: { ...process.env, FIXTURE_ROOT: tmp, FIXTURE_SCANNER: scanner }, mergeOutput: true },
    )
    assert.equal(result.code, code, result.stdout)
    assert.ok(result.stdout.includes(marker), result.stdout)
  })
}

function fixture(entries: string) {
  writeFileSync(config, `[install]\nminimumReleaseAgeExcludes = [${entries}]\n`)
}

try {
  writeFileSync(config, '[install]\nminimumReleaseAge = 259200\n')
  check('absent list', 0, '0 exemption(s)')
  fixture('')
  check('empty list', 0, '0 exemption(s)')
  fixture(
    [
      'pkg@1.2.3',
      '@scope/name@0.0.1-alpha.1',
      'a-b.c_d@10.20.30',
      '@_scope/-name@1.0.0',
      '@.scope/_name@1.0.0',
      '@scope/node_modules@1.0.0',
      'pkg@18446744073709551615.18446744073709551615.18446744073709551615-18446744073709551616',
    ]
      .map((spec) => JSON.stringify(spec))
      .join(', '),
  )
  check('exact names and versions including large numeric prerelease', 0, '7 exemption(s)')
  for (const spec of [
    'pkg',
    'pkg@^1.2.0',
    'pkg@latest',
    'pkg@1.0.0 || 1.0.1',
    '@scope@1.2.3',
    '@scope/name/extra@1.2.3',
    '@scope/.@1.0.0',
    '@scope/..@1.0.0',
    '@scope/.name@1.0.0',
    'Bad@1.2.3',
    '_bad@1.2.3',
    '.bad@1.2.3',
    'node_modules@1.2.3',
    'favicon.ico@1.2.3',
    '@Scope/name@1.2.3',
    '@scope/Name@1.2.3',
    'pkg@01.2.3',
    'pkg@1.2.3-01',
    'pkg@1.2.3-',
    'pkg@1.2.3+build',
    'pkg@1.2.3-alpha+build',
    'pkg@1.2.3+foo..bar',
    'pkg@1.2',
    'pkg@1.2.3 ',
    'pkg@18446744073709551616.0.0',
    'pkg@0.18446744073709551616.0',
    'pkg@0.0.18446744073709551616',
  ]) {
    fixture(JSON.stringify(spec))
    check(`reject ${spec}`, 1, spec)
  }
  const longName = '0'.repeat(214)
  fixture(`"${longName}@1.0.0"`)
  check('214-character package name', 0, '1 exemption(s)')
  fixture(`"${longName}a@1.0.0"`)
  check('reject 215-character package name', 1, 'not an exact package version')
  fixture('42')
  check('reject non-string', 1, 'minimumReleaseAgeExcludes[0] 42')
  fixture('"pkg@1.2.3", "pkg@1.2.3"')
  check('reject duplicate', 1, 'minimumReleaseAgeExcludes[1] "pkg@1.2.3" is duplicated')
  writeFileSync(config, '[install]\nminimumReleaseAgeExcludes = "pkg@1.2.3"\n')
  check('reject non-list', 1, 'not a list')
  writeFileSync(config, '[install]\nminimumReleaseAgeExcludes = [\n')
  check('reject malformed TOML', 1, 'Fix bunfig.toml')

  const copied = join(tmp, 'copied')
  const alternate = join(tmp, 'alternate')
  const entrypoint = join(copied, 'scripts/kit/check-release-age-excludes.ts')
  mkdirSync(join(copied, 'scripts/kit'), { recursive: true })
  mkdirSync(alternate)
  copyFileSync(scanner, entrypoint)
  writeFileSync(join(alternate, 'bunfig.toml'), '[install]\nminimumReleaseAgeExcludes = []\n')
  function production(name: string, list: string, code: number, marker: string) {
    suite.test(name, () => {
      writeFileSync(
        join(copied, 'bunfig.toml'),
        `[install]\nminimumReleaseAgeExcludes = [${list}]\n`,
      )
      const result = run('bun', [...flags, entrypoint], {
        cwd: alternate,
        env: {
          ...process.env,
          RELEASE_AGE_ROOT: alternate,
          FIXTURE_ROOT: alternate,
          FIXTURE_SCANNER: scanner,
        },
        mergeOutput: true,
      })
      assert.equal(result.code, code, result.stdout)
      assert.ok(result.stdout.includes(marker), result.stdout)
    })
  }
  production(
    'copied production entrypoint accepts valid script-relative config',
    '',
    0,
    'check-release-age-excludes: OK (0 exemption(s))',
  )
  production(
    'production entrypoint rejects invalid script-relative config despite cwd and environment',
    '"pkg"',
    1,
    'minimumReleaseAgeExcludes[0] "pkg" is not an exact package version',
  )
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
await suite.finish()
