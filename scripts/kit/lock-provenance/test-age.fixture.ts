import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import data from './packuments.fixture.json'
import { checkRegistry } from './registry'
import type { RegistryCase } from './test-registry.fixture'

type Rows = NonNullable<RegistryCase['rows']>
const toml = '[install]\nminimumReleaseAge = 3600\n'
const young = '2024-10-31T22:42:48.625Z'
const aged = '2024-10-31T23:42:48.624Z'
const ageRepair = /younger than minimumReleaseAge.*wait.*minimumReleaseAgeExcludes/
const tslibId = 'tslib@2.8.1'
const exclusion = 'minimumReleaseAgeExcludes = ["tslib@2.8.1"]\n'
const tslibRequest = 'https://registry.npmjs.org/tslib'

export async function testRegistryAge(
  run: (scenario: RegistryCase) => Promise<{ url: string }[]>,
  good: Rows,
  corrupted: Rows[string],
) {
  const base = { tslib: good.tslib! }
  await run({ toml, now: young, expected: ageRepair })
  await run({ toml, now: aged })
  await run({ toml: toml + exclusion, now: young })
  await run({ base: {}, toml, baseToml: toml, productExcludes: [tslibId], now: young })
  await run({
    toml,
    now: young,
    packument: { versions: data.tslib.versions },
    expected: /release age.*no valid time.*tslib/,
  })
  await run({
    toml,
    now: young,
    packument: { ...data.tslib, time: { '2.8.1': 'not a date' } },
    expected: /release age.*no valid time/,
  })
  assert.equal(
    (await run({ toml, baseToml: toml, now: young, base: { tslib: corrupted } })).length,
    1,
  )
  await run({
    toml,
    baseToml: toml,
    now: young,
    base,
    rows: { tslib: corrupted },
    expected: /integrity.*regenerate/,
  })
  await run({ now: young, packument: { versions: data.tslib.versions } })

  const settings = { base, toml, baseToml: toml }
  const timeOnly = { time: data.tslib.time }
  for (const removal of [{ baseToml: toml + exclusion }, { baseProductExcludes: [tslibId] }]) {
    const removed = { ...settings, ...removal, packument: timeOnly }
    assert.equal((await run({ ...removed, now: young, expected: ageRepair }))[0]?.url, tslibRequest)
    assert.equal((await run({ ...removed, now: aged, expectedChecked: 0 }))[0]?.url, tslibRequest)
  }
  assert.deepEqual(
    await run({ ...settings, baseToml: toml + exclusion, productExcludes: [tslibId], now: young }),
    [],
  )
  assert.deepEqual(await run({ ...settings, productExcludes: [tslibId], now: young }), [])
  assert.deepEqual(
    await run({ ...settings, baseToml: toml + exclusion, toml: toml + exclusion }),
    [],
  )
  assert.deepEqual(
    await run({ ...settings, baseToml: toml.replace('3600', '7200'), now: young }),
    [],
  )
  assert.deepEqual(await run({ ...settings, toml: '' }), [])
  assert.equal(
    (await run({ ...settings, baseTomlUnreadable: true, now: young, expected: ageRepair }))[0]?.url,
    tslibRequest,
  )

  const name = '@rollup/rollup-linux-x64-gnu'
  const rows = { ...base, 'tslib-alias': good.tslib!, [name]: good[name]! }
  assert.deepEqual(await run({ ...settings, base: rows, rows, productExcludes: [tslibId] }), [])
  const raised = await run({
    rows,
    base: rows,
    baseToml: toml.replace('3600', '1800'),
    toml,
    now: aged,
    packuments: { tslib: timeOnly, [name]: { time: { '4.52.5': '2024-01-01T00:00:00Z' } } },
    expectedChecked: 0,
  })
  assert.deepEqual(raised.map(({ url }) => url).sort(), [
    'https://registry.npmjs.org/@rollup%2frollup-linux-x64-gnu',
    tslibRequest,
  ])
}

export async function testKitSync(scratch: string, good: Rows) {
  const root = join(scratch, 'product-kit-sync')
  const env = {
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  }
  mkdirSync(root)
  const git = (...args: string[]) => {
    const result = spawnSync('git', ['-C', root, ...args], { env, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  const put = (path: string, text: string) => writeFileSync(join(root, path), text)
  const lock = (packages: Rows) => put('bun.lock', JSON.stringify({ lockfileVersion: 2, packages }))
  const policy = JSON.stringify({ sources: [], scopes: {}, trustedDependencies: [] })
  const age = '[install]\nminimumReleaseAge = 259200\n'
  const kitYoung = '@babel/parser'
  const kitOld = '@rollup/rollup-linux-x64-gnu'
  const fetch = async (url: string) => {
    const name = decodeURIComponent(new URL(String(url)).pathname.slice(1))
    assert.ok(name === kitYoung || name === kitOld, `unexpected request for ${name}`)
    return Response.json(data[name])
  }
  mkdirSync(join(root, 'config/kit'), { recursive: true })
  mkdirSync(join(root, 'config/product'))
  put('config/kit/lock-policy.json', policy)
  git('init', '-q')
  const snapshot = () => {
    git('add', '--all')
    return git('write-tree')
  }
  const productPolicy = 'config/product/lock-policy.json'
  const olderKitRows = { chokidar: good.chokidar! }
  lock(olderKitRows)
  put('bunfig.toml', age)
  const olderKit = git('commit-tree', snapshot(), '-m', 'older Kit')
  put(productPolicy, policy)
  const productRows = { tslib: good.tslib! }
  lock({ ...olderKitRows, ...productRows })
  const product = git('commit-tree', snapshot(), '-p', olderKit, '-m', 'Product main')
  const kitRows = { ...olderKitRows, [kitYoung]: good[kitYoung]!, [kitOld]: good[kitOld]! }
  for (const exempt of [true, false]) {
    lock(kitRows)
    put(
      'bunfig.toml',
      age + (exempt ? 'minimumReleaseAgeExcludes = ["@babel/parser@7.28.5"]\n' : ''),
    )
    const kit = git('commit-tree', snapshot(), '-p', olderKit, '-m', 'Kit update')
    lock({ ...productRows, ...kitRows })
    const merge = git('commit-tree', snapshot(), '-p', product, '-p', kit, '-m', 'sync Kit')
    git('update-ref', 'HEAD', merge)
    const result = checkRegistry(root, false, {
      env: { GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'pull_request', GITHUB_SHA: merge },
      now: () => Date.parse('2025-10-24T00:00:00Z'),
      fetch,
    })
    if (exempt) assert.deepEqual(await result, { base: product, checked: 2, requests: 2 })
    else await assert.rejects(result, /@babel\/parser.*younger than minimumReleaseAge/)
  }
}
