import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Dict } from './input'
import data from './packuments.fixture.json'
import { checkTreeSettings, lockPolicy } from './policy'
import { checkRegistry } from './registry'
import { testKitSync, testRegistryAge } from './test-age.fixture'
import { testRegistryBindings } from './test-bindings.fixture'
import { testRegistryProjection } from './test-projection.fixture'

type Name = keyof typeof data
type Row = [string, string, Dict, string]
const npm = 'https://registry.npmjs.org/'
const scoped = 'https://scope.example.invalid/npm/'
const rollup = '@rollup/rollup-linux-x64-gnu'
const babel = '@babel/parser'
const versionDoc = data[rollup].versions['4.52.5']
const scopeTarball = versionDoc.dist.tarball.replace(npm, scoped)

function fixturePackument(
  url: string,
  scope: string | undefined,
  packuments: Record<string, unknown> | undefined,
) {
  const name = decodeURIComponent(new URL(url).pathname.replace(/^\/(?:npm\/)?/, '')) as Name
  if (packuments && Object.hasOwn(packuments, name)) return packuments[name]
  if (!(scope && name === rollup) || url.startsWith(npm)) return data[name]
  return {
    ...data[rollup],
    versions: {
      '4.52.5': {
        ...versionDoc,
        dist: { ...versionDoc.dist, tarball: versionDoc.dist.tarball.replace(npm, scope) },
      },
    },
  }
}

// Explicit lock values, independent of the projection under test.
const good: Record<Name, Row> = {
  [babel]: [
    '@babel/parser@7.28.5',
    '',
    { dependencies: { '@babel/types': '^7.28.5' }, bin: './bin/babel-parser.js' },
    data[babel].versions['7.28.5'].dist.integrity,
  ],
  [rollup]: [
    '@rollup/rollup-linux-x64-gnu@4.52.5',
    '',
    { os: 'linux', cpu: 'x64', libc: 'glibc' },
    versionDoc.dist.integrity,
  ],
  webpack: [
    'webpack@5.102.1',
    '',
    {
      dependencies: { acorn: '^8.15.0' },
      peerDependencies: { 'webpack-cli': '*' },
      optionalPeers: ['webpack-cli'],
      bin: { webpack: 'bin/webpack.js' },
    },
    data.webpack.versions['5.102.1'].dist.integrity,
  ],
  chokidar: [
    'chokidar@3.6.0',
    '',
    { optionalDependencies: { fsevents: '~2.3.2' } },
    data.chokidar.versions['3.6.0'].dist.integrity,
  ],
  tslib: ['tslib@2.8.1', '', {}, data.tslib.versions['2.8.1'].dist.integrity],
  '@tailwindcss/oxide-wasm32-wasi': [
    '@tailwindcss/oxide-wasm32-wasi@4.1.16',
    '',
    { dependencies: { tslib: '^2.4.0' }, cpu: 'none' },
    data['@tailwindcss/oxide-wasm32-wasi'].versions['4.1.16'].dist.integrity,
  ],
}

const encode = (rows: Record<string, Row>, packageExtensions?: Dict) =>
  JSON.stringify({ lockfileVersion: 2, packages: rows, packageExtensions })
export type RegistryCase = {
  base?: Record<string, Row>
  baseNpmrc?: string
  baseNpmrcUnreadable?: boolean
  baseScope?: string
  baseSources?: RegistryCase['sources']
  baseToml?: string
  baseTomlUnreadable?: boolean
  baseProductExcludes?: string[]
  rows?: Record<string, Row>
  toml?: string
  npmrc?: string
  scope?: boolean | string
  productScope?: string
  productExcludes?: string[]
  checkSettings?: boolean
  packageExtensions?: Dict
  sources?: { id: string; url: string; integrity: string }[]
  env?: NodeJS.ProcessEnv
  now?: string
  replies?: (Response | Error)[]
  packument?: unknown
  packuments?: Record<string, unknown>
  expected?: RegExp | ((error: Error) => boolean)
  expectedRequest?: string
  expectedChecked?: number
  /** Omit the Product inheritance marker and policy: the tree is the Kit. */
  kit?: boolean
}

/** Write the Product marker and policy unless the case is the Kit; return the base marker. */
function productTree(root: string, kit: boolean | undefined, policy: string) {
  rmSync(join(root, 'config/product'), { force: true, recursive: true })
  if (kit) return
  mkdirSync(join(root, 'config/product'), { recursive: true })
  writeFileSync(join(root, 'config/product/inheritance.json'), '{}')
  writeFileSync(join(root, 'config/product/lock-policy.json'), policy)
  return '{}'
}

export async function testRegistryCases(scratch: string) {
  const root = join(scratch, 'registry-cases')
  mkdirSync(join(root, 'config/kit'), { recursive: true })
  const write = (file: string, contents: string) => writeFileSync(join(root, file), contents)
  async function run({
    base,
    baseNpmrc,
    baseNpmrcUnreadable,
    baseScope,
    baseSources,
    baseToml,
    baseTomlUnreadable,
    baseProductExcludes,
    rows = { tslib: good.tslib },
    toml = '',
    npmrc = '',
    scope,
    productScope,
    productExcludes,
    checkSettings,
    packageExtensions,
    sources = [],
    env = {},
    now = '2025-10-24T00:00:00Z',
    replies,
    packument,
    packuments,
    expected,
    expectedRequest,
    expectedChecked,
    kit,
  }: RegistryCase = {}) {
    write('bun.lock', encode(rows, packageExtensions))
    write('bunfig.toml', toml)
    write('.npmrc', npmrc)
    const scopeRegistry = scope === true ? scoped : scope || undefined
    const policy = (
      registry: string | undefined,
      pins: RegistryCase['sources'] = [],
      minimumReleaseAgeExcludes?: string[],
    ) =>
      JSON.stringify({
        sources: pins,
        scopes: registry ? { '@rollup': registry } : {},
        trustedDependencies: [],
        minimumReleaseAgeExcludes,
      })
    write('config/kit/lock-policy.json', policy(scopeRegistry, sources))
    const marker = productTree(root, kit, policy(productScope, [], productExcludes))
    const baseBlobs: Record<string, string | undefined> = {
      'bun.lock': base && encode(base),
      '.npmrc': baseNpmrc,
      'config/kit/lock-policy.json': baseScope && policy(baseScope, baseSources),
      'bunfig.toml': baseTomlUnreadable ? undefined : baseToml,
      'config/product/lock-policy.json':
        baseProductExcludes && policy(undefined, [], baseProductExcludes),
      'config/product/inheritance.json': marker,
    }
    const calls: { url: string; authorization: string | null }[] = []
    const baseFile = (path: string) =>
      (path === '.npmrc' && baseNpmrcUnreadable) ||
      (path === 'bunfig.toml' && baseTomlUnreadable) ||
      baseBlobs[path] !== undefined
    const result = (async () => {
      if (checkSettings) checkTreeSettings(root, lockPolicy(root))
      return checkRegistry(root, !base, {
        env,
        now: () => Date.parse(now),
        git: (_root, args) => {
          if (args[0] === 'ls-tree') {
            const path = args[3]!
            return baseFile(path) ? `100644 blob ${'a'.repeat(40)}\t${path}\n` : ''
          }
          return args[0] === 'cat-file'
            ? baseBlobs[args[2]?.split(':', 2)[1] ?? '']
            : 'a'.repeat(40)
        },
        async fetch(url, init) {
          const headers = new Headers(init.headers)
          assert.equal(headers.get('Accept'), 'application/json')
          assert.equal(init.redirect, 'error')
          assert.ok(init.signal)
          calls.push({ url, authorization: headers.get('Authorization') })
          if (expectedRequest && url !== expectedRequest) return new Response(null, { status: 404 })
          const reply = replies?.shift()
          if (reply instanceof Error) throw reply
          return (
            reply ?? Response.json(packument ?? fixturePackument(url, scopeRegistry, packuments))
          )
        },
      })
    })()
    if (expected) await assert.rejects(result, expected)
    else {
      const summary = await result
      assert.equal(summary.requests, calls.length)
      if (expectedChecked !== undefined) assert.equal(summary.checked, expectedChecked)
    }
    assert.equal(replies?.length ?? 0, 0, 'unconsumed reply')
    return calls
  }
  assert.deepEqual(await run({ base: { tslib: good.tslib } }), [])
  const original = good[babel]
  const reordered: Row = [
    original[0],
    '',
    { bin: original[2].bin, dependencies: original[2].dependencies },
    original[3],
  ]
  assert.deepEqual(
    await run({ base: { [babel]: original }, rows: { [`parent/${babel}`]: reordered } }),
    [],
  )
  assert.equal((await run({ rows: good })).length, 6)
  const bundle = '@tailwindcss/oxide-wasm32-wasi'
  assert.equal(
    (
      await run({
        rows: {
          [bundle]: good[bundle],
          tslib: good.tslib,
          [`${bundle}/tslib`]: ['tslib@2.8.1', '', { bundled: true }, good.tslib[3]],
        },
      })
    ).length,
    2,
  )
  const corrupted = structuredClone(good.tslib)
  corrupted[3] = 'different'
  await run({ rows: { tslib: corrupted }, expected: /packages\["tslib"\] integrity.*regenerate/ })
  for (const [name, field, value] of [
    [babel, 'dependencies', {}],
    ['chokidar', 'optionalDependencies', {}],
    ['webpack', 'peerDependencies', {}],
    ['webpack', 'optionalPeers', []],
    [babel, 'bin', './invalid.js'],
    [rollup, 'os', 'darwin'],
    [rollup, 'cpu', 'arm64'],
    [rollup, 'libc', 'musl'],
    ['tslib', 'extra', true],
  ] as const) {
    const [id, url, info, integrity] = good[name]
    await run({
      rows: { [name]: [id, url, { ...info, [field]: value }, integrity] },
      expected: new RegExp(`info\\.${field}.*regenerate`),
    })
  }
  const scopeRow: Row = [good[rollup][0], scopeTarball, good[rollup][2], good[rollup][3]]
  await run({
    scope: true,
    npmrc: `@rollup:registry=${scoped}\n`,
    rows: { [rollup]: [scopeRow[0], `${scoped}other.tgz`, scopeRow[2], scopeRow[3]] },
    expected: /tarball URL.*regenerate/,
  })
  await run({ rows: { [rollup]: [scopeRow[0], '', { os: 'linux', cpu: 'x64' }, scopeRow[3]] } })
  await testRegistryProjection(run)
  await testRegistryBindings(run, good, rollup, scoped)
  const tslib = data.tslib.versions['2.8.1']
  await run({
    rows: { tslib: [good.tslib[0], '', {}, 'sha1-YS7+TtI11Wfoq6Xypfq3AoCt6D8='] },
    packument: { versions: { '2.8.1': { ...tslib, dist: { shasum: tslib.dist.shasum } } } },
  })
  await run({
    rows: { tslib: ['tslib@0.0.1', '', {}, good.tslib[3]] },
    expected: /the registry does not list tslib@0\.0\.1/,
  })
  await run({
    replies: [new Response(null, { status: 404 })],
    expected: /the registry does not list tslib@2\.8\.1/,
  })
  const fromNetwork = /could not be reached.*tslib.*rerun with network access/
  await run({ replies: [new Error('transport'), new Error('transport')], expected: fromNetwork })
  const unavailable = () => new Response(null, { status: 503 })
  await run({
    replies: [unavailable(), unavailable()],
    expected: /answered 503.*tslib.*rerun with network access/,
  })
  assert.equal((await run({ replies: [unavailable(), Response.json(data.tslib)] })).length, 2)
  assert.equal(
    (await run({ replies: [new Response(null, { status: 429 }), Response.json(data.tslib)] }))
      .length,
    2,
  )
  await run({
    replies: [Response.redirect('https://scope.example.invalid')],
    expected: /answered 302.*tslib.*rerun with network access/,
  })
  await testRegistryAge(run, good, corrupted)
  await testKitSync(scratch, good)
}
