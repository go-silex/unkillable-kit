import assert from 'node:assert/strict'
import data from './packuments.fixture.json'
import type { RegistryCase } from './test-registry.fixture'

export async function testRegistryProjection(run: (scenario: RegistryCase) => Promise<unknown[]>) {
  const tslib = data.tslib.versions['2.8.1']
  const id = 'tslib@2.8.1'
  const { integrity } = tslib.dist
  for (const identity of [{ name: 'different' }, { version: '2.8.0' }]) {
    await run({
      packument: { versions: { '2.8.1': { ...tslib, ...identity } } },
      expected: /name\/version.*does not match the locked id.*regenerate/,
    })
  }
  await run({
    rows: { 'missing/tslib': [id, '', { bundled: true }, integrity] },
    expected: /packages\["missing\/tslib"\] info\.bundled.*regenerate/,
  })
  const parent = '@tailwindcss/oxide-wasm32-wasi'
  const parentManifest = data[parent].versions['4.1.16']
  const parents: NonNullable<RegistryCase['base']> = {
    [parent]: [
      `${parent}@4.1.16`,
      '',
      { dependencies: { tslib: '^2.4.0' }, cpu: 'none' },
      parentManifest.dist.integrity,
    ],
  }
  const bundled: NonNullable<RegistryCase['rows']> = {
    ...parents,
    [`${parent}/tslib`]: [id, '', { bundled: true }, integrity],
  }
  assert.equal(
    (
      await run({
        base: parents,
        rows: bundled,
        packageExtensions: { [`${parent}@4.1.16`]: { dependencies: ['tslib'] } },
      })
    ).length,
    2,
  )
  await run({
    rows: { tslib: [id, '', {}, integrity], 'tslib/tslib': [id, '', { bundled: true }, integrity] },
    expected: /packages\["tslib\/tslib"\] info\.bundled.*regenerate/,
  })
  const ordinaryVersion = '4.1.17'
  const ordinaryParent = {
    ...parentManifest,
    version: ordinaryVersion,
    bundleDependencies: undefined,
    bundledDependencies: undefined,
  }
  const ordinaryRows: NonNullable<RegistryCase['rows']> = {
    ...bundled,
    [parent]: [
      `${parent}@${ordinaryVersion}`,
      '',
      parents[parent]![2],
      parentManifest.dist.integrity,
    ],
  }
  const ordinaryBundleCase = {
    rows: ordinaryRows,
    packuments: { [parent]: { versions: { [ordinaryVersion]: ordinaryParent } } },
    expected: /packages\["@tailwindcss\/oxide-wasm32-wasi\/tslib"\] info\.bundled.*regenerate/,
  }
  await run(ordinaryBundleCase)
  await run({ ...ordinaryBundleCase, base: bundled })
  await run({
    rows: { ...bundled, [`${parent}/tslib`]: [id, '', {}, integrity] },
    expected: /info\.bundled.*regenerate/,
  })
  const extended: NonNullable<RegistryCase['rows']> = {
    'tslib-alias': [id, '', { dependencies: { additional: '^1.0.0' } }, integrity],
  }
  const packageExtensions = { [id]: { dependencies: ['additional'] } }
  assert.deepEqual(await run({ base: extended, rows: extended, packageExtensions }), [])
  const extensionRefusal =
    'bun.lock packages["tslib-alias"] packageExtensions: ' +
    'an extended row cannot be verified against the registry; ' +
    'remove the rule for tslib or keep the row unchanged'
  assert.deepEqual(
    await run({
      base: { 'tslib-alias': [id, '', {}, integrity] },
      rows: extended,
      packageExtensions,
      expected: (error) => error.message === extensionRefusal,
    }),
    [],
  )
  assert.equal(
    (
      await run({
        base: extended,
        rows: { ...extended, ...parents },
        packageExtensions,
      })
    ).length,
    1,
  )
  assert.equal(
    (await run({ packageExtensions: { 'tslib@2.7.0': { dependencies: ['additional'] } } })).length,
    1,
  )
  const weak = 'sha1-YS7+TtI11Wfoq6Xypfq3AoCt6D8='
  const pack = (dist: { integrity?: string; shasum?: string }) => ({
    versions: { '2.8.1': { ...tslib, dist } },
  })
  const multiple = pack({ integrity: `${weak} ${integrity}?opaque` })
  await run({ packument: multiple })
  const weaker: NonNullable<RegistryCase['rows']> = { tslib: [id, '', {}, weak] }
  await run({ rows: weaker, packument: multiple, expected: /integrity.*regenerate/ })
  await run({
    rows: weaker,
    packument: pack({ integrity: 'sha512-%%% sha999-valid', shasum: tslib.dist.shasum }),
  })
  await run({
    rows: { tslib: [id, '', {}, 'sha512-%%%'] },
    packument: pack({ integrity: 'sha512-%%%' }),
    expected: /integrity.*regenerate/,
  })
  const digest = (n: number) => Buffer.alloc(n, 42).toString('base64').replace(/[=]+$/, '')
  for (const [algorithm, size] of [
    ['sha256', 32],
    ['sha384', 48],
  ] as const) {
    const sri = `${algorithm}-${digest(size)}`
    await run({
      rows: { tslib: [id, '', {}, `${sri}==`] },
      packument: pack({ integrity: sri }),
    })
  }
  const url = 'https://archive.example.invalid/tslib-2.8.1.tgz'
  assert.deepEqual(
    await run({ rows: { tslib: [id, url, {}, integrity] }, sources: [{ id, url, integrity }] }),
    [],
  )

  const chokidar = data.chokidar.versions['3.6.0']
  const dependencies = { fsevents: '~2.3.2' }
  const normalized = { optionalDependencies: dependencies }
  const duplicate = {
    ...data.chokidar,
    versions: { '3.6.0': { ...chokidar, dependencies } },
  }
  await run({
    rows: { chokidar: ['chokidar@3.6.0', '', normalized, chokidar.dist.integrity] },
    packument: duplicate,
  })
  await run({
    rows: {
      chokidar: [
        'chokidar@3.6.0',
        '',
        { ...normalized, unresolved: ['fsevents'] },
        chokidar.dist.integrity,
      ],
    },
    expected: /info\.unresolved.*regenerate/,
  })
  const elsewhere: NonNullable<RegistryCase['base']> = {
    'other/fsevents': ['fsevents@2.3.3', '', {}, integrity],
  }
  await run({
    base: elsewhere,
    rows: {
      ...elsewhere,
      chokidar: [
        'chokidar@3.6.0',
        '',
        { ...normalized, unresolved: ['fsevents'] },
        chokidar.dist.integrity,
      ],
    },
  })
  await run({
    base: elsewhere,
    rows: { ...elsewhere, chokidar: ['chokidar@3.6.0', '', normalized, chokidar.dist.integrity] },
    expected: /info\.unresolved.*regenerate/,
  })
  await run({
    rows: {
      chokidar: ['chokidar@3.6.0', '', { ...normalized, dependencies }, chokidar.dist.integrity],
    },
    packument: duplicate,
    expected: /info\.dependencies.*regenerate/,
  })

  const webpack = data.webpack.versions['5.102.1']
  const webpackInfo = {
    dependencies: { acorn: '^8.15.0' },
    peerDependencies: { 'webpack-cli': '*' },
    bin: { webpack: 'bin/webpack.js' },
  }
  const placed: NonNullable<RegistryCase['base']> = {
    'webpack-cli': ['webpack-cli@6.0.1', '', {}, 'unchanged fixture integrity'],
  }
  await run({
    base: placed,
    rows: {
      ...placed,
      webpack: ['webpack@5.102.1', '', webpackInfo, webpack.dist.integrity],
    },
    expected: /info\.optionalPeers.*regenerate/,
  })
  await run({
    base: placed,
    rows: {
      ...placed,
      webpack: [
        'webpack@5.102.1',
        '',
        { ...webpackInfo, optionalPeers: ['webpack-cli'] },
        webpack.dist.integrity,
      ],
    },
  })
  const indirectPeer = { 'other/webpack-cli': placed['webpack-cli']! }
  const peerInfo = { ...webpackInfo, optionalPeers: ['webpack-cli'] }
  await run({
    base: indirectPeer,
    rows: {
      ...indirectPeer,
      webpack: ['webpack@5.102.1', '', peerInfo, webpack.dist.integrity],
    },
  })
  await run({
    base: indirectPeer,
    rows: {
      ...indirectPeer,
      webpack: [
        'webpack@5.102.1',
        '',
        { ...peerInfo, unresolved: ['webpack-cli'] },
        webpack.dist.integrity,
      ],
    },
    expected: /info\.unresolved.*regenerate/,
  })

  const scripted = { ...tslib, scripts: { install: 'node ./install.js' } }
  const scriptPackument = { ...data.tslib, versions: { '2.8.1': scripted } }
  await run({ packument: scriptPackument })
  await run({
    base: {},
    packument: scriptPackument,
    expected: /info\.hasInstallScript.*regenerate/,
  })
  await run({
    base: { tslib: [id, '', { hasInstallScript: true }, integrity] },
    packument: scriptPackument,
  })
  await run({
    rows: { tslib: [id, '', { hasInstallScript: true }, integrity] },
    packument: scriptPackument,
  })
  await run({
    rows: { tslib: [id, '', { hasInstallScript: false }, integrity] },
    packument: scriptPackument,
    expected: /info\.hasInstallScript.*regenerate/,
  })

  const files = { ...tslib, directories: { bin: './tools' } }
  const binDirPackument = { ...data.tslib, versions: { '2.8.1': files } }
  await run({
    rows: { tslib: [id, '', { binDir: './tools' }, integrity] },
    packument: binDirPackument,
  })
  for (const info of [{}, { binDir: './different' }]) {
    await run({
      rows: { tslib: [id, '', info, integrity] },
      packument: binDirPackument,
      expected: /info\.binDir.*regenerate/,
    })
  }
}
