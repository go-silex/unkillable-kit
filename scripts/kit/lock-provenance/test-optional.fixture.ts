import assert from 'node:assert/strict'
import { checkGraph } from './graph'
import data from './packuments.fixture.json'
import type { RegistryCase } from './test-registry.fixture'

export async function testOptionalDependencies(
  run: (scenario: RegistryCase) => Promise<unknown[]>,
) {
  const id = 'tslib@2.8.1'
  const { integrity } = data.tslib.versions['2.8.1'].dist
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
  })
  const visible: NonNullable<RegistryCase['base']> = {
    fsevents: ['fsevents@1.2.0', '', {}, integrity],
    tslib: [id, '', {}, integrity],
  }
  const optionalManifest = {
    ...chokidar,
    dependencies: { tslib: '^2.0.0' },
    optionalDependencies: { ...dependencies, 'fsevents-alias': 'npm:fsevents@~2.3.2' },
  }
  const visibleRows: NonNullable<RegistryCase['rows']> = {
    ...visible,
    'fsevents-alias': ['fsevents@1.2.0', '', {}, integrity],
    chokidar: [
      'chokidar@3.6.0',
      '',
      {
        dependencies: optionalManifest.dependencies,
        optionalDependencies: optionalManifest.optionalDependencies,
        unresolved: ['fsevents', 'fsevents-alias'],
      },
      chokidar.dist.integrity,
    ],
  }
  const lock = {
    lockfileVersion: 2,
    workspaces: {
      '': {
        dependencies: {
          chokidar: '3.6.0',
          fsevents: '1.2.0',
          'fsevents-alias': 'npm:fsevents@1.2.0',
        },
      },
    },
    packages: visibleRows,
  }
  const graphPolicy = {
    sources: new Set<string>(),
    scopes: new Map(),
    trusted: new Set<string>(),
    ageExcludes: new Set<string>(),
    repairFile: '',
  }
  checkGraph(lock, graphPolicy)
  const [chokidarId, url, info, sri] = visibleRows.chokidar!
  const requiredMissing = {
    ...lock,
    packages: {
      fsevents: visibleRows.fsevents!,
      'fsevents-alias': visibleRows['fsevents-alias']!,
      chokidar: [
        chokidarId,
        url,
        { ...info, unresolved: ['fsevents', 'fsevents-alias', 'tslib'] },
        sri,
      ],
    },
  }
  assert.throws(
    () => checkGraph(requiredMissing, graphPolicy),
    /dependencies\.tslib has no locked package/,
  )
  const visibleCase = {
    base: { ...visible, 'fsevents-alias': visibleRows['fsevents-alias']! },
    rows: visibleRows,
    packument: { versions: { '3.6.0': optionalManifest } },
  }
  assert.equal((await run(visibleCase)).length, 1)
  for (const unresolved of [['tslib'], ['fsevents', 'fsevents'], ['fsevents-alias', 'fsevents']]) {
    const [id, url, info, sri] = visibleRows.chokidar!
    await run({
      ...visibleCase,
      rows: { ...visibleRows, chokidar: [id, url, { ...info, unresolved }, sri] },
      expected: /info\.unresolved.*regenerate/,
    })
  }
  await run({
    rows: {
      chokidar: ['chokidar@3.6.0', '', { ...normalized, dependencies }, chokidar.dist.integrity],
    },
    packument: duplicate,
    expected: /info\.dependencies.*regenerate/,
  })
}
