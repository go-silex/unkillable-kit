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

  const scripted = { ...tslib, scripts: { install: 'node ./install.js' } }
  const scriptPackument = { ...data.tslib, versions: { '2.8.1': scripted } }
  await run({ packument: scriptPackument })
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
