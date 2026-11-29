import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import data from './packuments.fixture.json'
import type { RegistryCase } from './test-registry.fixture'

type Rows = NonNullable<RegistryCase['rows']>
type Run = (scenario: RegistryCase) => Promise<{ url: string; authorization: string | null }[]>

export async function testRegistryBindings(run: Run, good: Rows, rollup: string, scoped: string) {
  const npm = 'https://registry.npmjs.org/'
  const row = good[rollup]!
  const rows = { [rollup]: row }
  const suffix = '@rollup%2frollup-linux-x64-gnu'
  const base = { scope: true, rows }
  const npmrc = `@rollup:registry=${scoped}\n`
  assert.equal((await run(base))[0]?.url, `${npm}${suffix}`)
  assert.equal((await run({ ...base, base: rows, npmrc }))[0]?.url, `${scoped}${suffix}`)
  assert.equal((await run({ ...base, base: rows, baseNpmrc: npmrc }))[0]?.url, `${npm}${suffix}`)
  assert.deepEqual(await run({ ...base, base: rows, baseNpmrc: npmrc, npmrc }), [])
  // Explicit tarballs bind to the matching policy registry even when .npmrc is absent.
  const [id, , info, integrity] = row
  const manifest = data['@rollup/rollup-linux-x64-gnu'].versions['4.52.5']
  const scopeRow: Rows[string] = [id, manifest.dist.tarball.replace(npm, scoped), info, integrity]
  assert.equal((await run({ ...base, rows: { [rollup]: scopeRow } }))[0]?.url, `${scoped}${suffix}`)
  const explicitRows = { [rollup]: scopeRow }
  assert.deepEqual(
    await run({ ...base, base: explicitRows, rows: explicitRows, baseScope: scoped }),
    [],
  )
  const oldScope = `${new URL(scoped).origin}/`
  const rebound = await run({
    ...base,
    base: explicitRows,
    rows: explicitRows,
    baseScope: oldScope,
  })
  assert.equal(rebound[0]?.url, `${scoped}${suffix}`)
  const overlapping = await run({
    rows: explicitRows,
    scope: oldScope,
    productScope: scoped,
    packument: {
      versions: {
        [manifest.version]: { ...manifest, dist: { ...manifest.dist, tarball: scopeRow[1] } },
      },
    },
  })
  assert.deepEqual(overlapping, [{ url: `${scoped}${suffix}`, authorization: null }])
  const pinned = { id, url: scopeRow[1], integrity: good.tslib![3] }
  assert.deepEqual(
    await run({
      ...base,
      rows: { [rollup]: [id, pinned.url, info, pinned.integrity] },
      sources: [pinned],
    }),
    [],
  )
  const legacy: Rows[string] = [id, '', { os: 'linux', cpu: 'x64' }, integrity]
  await run({ base: {}, rows: { [rollup]: legacy }, expected: /info\.libc.*regenerate/ })
  assert.equal((await run({ base: rows, rows: { [rollup]: legacy } })).length, 1)

  const credential = (kind: string, value: string) =>
    `//scope.example.invalid/npm/:${kind}=${value}\n`
  const variable = 'SCOPE_TOKEN'
  const reference = `\${${variable}}`
  const scopedCase = {
    ...base,
    npmrc: npmrc + credential('_authToken', reference),
    rows: { [rollup]: scopeRow },
  }
  const sample = randomUUID()
  const redacted = (expected: RegExp) => (error: Error) => {
    assert.ok(!error.message.includes(sample), 'scope credential leaked in a refusal')
    return expected.test(error.message)
  }
  const sent = await run({
    ...scopedCase,
    rows: { ...scopedCase.rows, tslib: good.tslib! },
    env: { SCOPE_TOKEN: sample },
  })
  const scopedCall = sent.find((call) => call.url.startsWith(scoped))
  assert.ok(scopedCall?.authorization === `Bearer ${sample}`, 'scoped bearer was not sent')
  assert.equal(scopedCall.url, `${scoped}${suffix}`)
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
  const http = scoped.replace('https:', 'http:')
  const httpCase = { ...base, scope: http, npmrc: npmrc.replace(scoped, http), checkSettings: true }
  assert.deepEqual(await run(httpCase), [{ url: `${http}${suffix}`, authorization: null }])
  const insecureCredentials = {
    ...httpCase,
    npmrc: httpCase.npmrc + credential('_authToken', reference),
    env: { SCOPE_TOKEN: sample },
  }
  assert.deepEqual(
    await run({ ...insecureCredentials, expected: redacted(/credentials require HTTPS/) }),
    [],
  )
  // Verify the transport's independent guard even when the offline check is bypassed.
  const transport = await run({ ...insecureCredentials, checkSettings: false })
  assert.equal(transport[0]?.url, `${http}${suffix}`)
  assert.ok(transport[0]?.authorization === null, 'HTTP request must not carry Authorization')
}
