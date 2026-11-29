import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Dict } from './input'
import data from './packuments.fixture.json'
import { checkRegistry } from './registry'
import { testRegistryProjection } from './test-projection.fixture'

type Name = keyof typeof data
type Row = [string, string, Dict, string]
const npm = 'https://registry.npmjs.org/'
const scoped = 'https://scope.example.invalid/npm/'
const rollup = '@rollup/rollup-linux-x64-gnu'
const babel = '@babel/parser'
const versionDoc = data[rollup].versions['4.52.5']
const scopeTarball = versionDoc.dist.tarball.replace(npm, scoped)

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

const encode = (rows: Record<string, Row>) => JSON.stringify({ lockfileVersion: 2, packages: rows })
export type RegistryCase = {
  base?: Record<string, Row>
  rows?: Record<string, Row>
  toml?: string
  npmrc?: string
  scope?: boolean
  sources?: { id: string; url: string; integrity: string }[]
  env?: NodeJS.ProcessEnv
  now?: string
  replies?: (Response | Error)[]
  packument?: unknown
  expected?: RegExp | ((error: Error) => boolean)
}

export async function testRegistryCases(scratch: string) {
  const root = join(scratch, 'registry-cases')
  mkdirSync(join(root, 'config/kit'), { recursive: true })
  const write = (file: string, contents: string) => writeFileSync(join(root, file), contents)
  async function run({
    base,
    rows = { tslib: good.tslib },
    toml = '',
    npmrc = '',
    scope,
    sources = [],
    env = {},
    now = '2025-10-24T00:00:00Z',
    replies,
    packument,
    expected,
  }: RegistryCase = {}) {
    write('bun.lock', encode(rows))
    write('bunfig.toml', toml)
    write('.npmrc', npmrc)
    write(
      'config/kit/lock-policy.json',
      JSON.stringify({
        sources,
        scopes: scope ? { '@rollup': scoped } : {},
        trustedDependencies: [],
      }),
    )
    const calls: { url: string; authorization: string | null }[] = []
    const result = checkRegistry(root, !base, {
      env,
      now: () => Date.parse(now),
      git: (_root, args) => (args[0] === 'cat-file' ? encode(base!) : 'a'.repeat(40)),
      async fetch(url, init) {
        const headers = new Headers(init.headers)
        assert.equal(headers.get('Accept'), 'application/json')
        assert.equal(init.redirect, 'error')
        assert.ok(init.signal)
        calls.push({ url, authorization: headers.get('Authorization') })
        const reply = replies?.shift()
        if (reply instanceof Error) throw reply
        const name = decodeURIComponent(new URL(url).pathname.replace(/^\/(?:npm\/)?/, '')) as Name
        const body =
          scope && name === rollup
            ? {
                ...data[rollup],
                versions: {
                  '4.52.5': { ...versionDoc, dist: { ...versionDoc.dist, tarball: scopeTarball } },
                },
              }
            : data[name]
        return reply ?? Response.json(packument ?? body)
      },
    })
    if (expected) await assert.rejects(result, expected)
    else assert.equal((await result).requests, calls.length)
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
    rows: { [rollup]: [scopeRow[0], `${scoped}other.tgz`, scopeRow[2], scopeRow[3]] },
    expected: /tarball URL.*regenerate/,
  })
  await run({ rows: { [rollup]: [scopeRow[0], '', { os: 'linux', cpu: 'x64' }, scopeRow[3]] } })
  await testRegistryProjection(run)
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

  const toml = '[install]\nminimumReleaseAge = 3600\n'
  const young = '2024-10-31T22:42:48.625Z'
  const ageRepair = /younger than minimumReleaseAge.*wait.*minimumReleaseAgeExcludes/
  await run({ toml, now: young, expected: ageRepair })
  await run({ toml, now: '2024-10-31T23:42:48.624Z' })
  await run({ toml: `${toml}minimumReleaseAgeExcludes = ["tslib@2.8.1"]`, now: young })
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
  assert.equal((await run({ toml, now: young, base: { tslib: corrupted } })).length, 1)
  await run({
    toml,
    now: young,
    base: { tslib: good.tslib },
    rows: { tslib: corrupted },
    expected: /integrity.*regenerate/,
  })
  await run({ now: young, packument: { versions: data.tslib.versions } })

  const credential = (kind: string, value: string) =>
    `//scope.example.invalid/npm/:${kind}=${value}\n`
  const variable = 'SCOPE_TOKEN'
  const reference = `\${${variable}}`
  const npmrc = `@rollup:registry=${scoped}\n${credential('_authToken', reference)}`
  const scopedCase = { scope: true, npmrc, rows: { [rollup]: scopeRow } }
  const sample = randomUUID()
  const redacted = (expected: RegExp) => (error: Error) => {
    assert.ok(!error.message.includes(sample), 'scope credential leaked in a refusal')
    return expected.test(error.message)
  }
  const sent = await run({
    ...scopedCase,
    rows: { ...scopedCase.rows, tslib: good.tslib },
    env: { SCOPE_TOKEN: sample },
  })
  const scopedCall = sent.find((call) => call.url.startsWith(scoped))
  assert.ok(scopedCall?.authorization === `Bearer ${sample}`, 'scoped bearer was not sent')
  assert.equal(scopedCall.url, `${scoped}@rollup%2frollup-linux-x64-gnu`)
  const publicCalls = sent.filter((call) => call.url.startsWith(npm))
  assert.equal(publicCalls.length, 1)
  assert.equal(publicCalls[0]?.url, `${npm}tslib`)
  assert.ok(publicCalls[0]?.authorization === null, 'credential on public call')
  for (const kind of ['_authToken', '_auth']) {
    const calls = await run({
      ...scopedCase,
      npmrc: credential(kind, sample),
      expected: redacted(/must use an environment variable/),
    })
    assert.equal(calls.length, 0)
  }
  const denied = await run({
    ...scopedCase,
    replies: [new Response(null, { status: 401 })],
    expected: /401.*environment variable SCOPE_TOKEN/,
  })
  assert.equal(denied[0]?.authorization, null)
  await run({
    ...scopedCase,
    env: { SCOPE_TOKEN: sample },
    replies: [new Error(sample), new Error(sample)],
    expected: redacted(/could not be reached/),
  })
}
