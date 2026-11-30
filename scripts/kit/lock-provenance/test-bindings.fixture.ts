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
  assert.equal(
    (await run({ ...base, base: rows, baseNpmrc: npmrc, baseScope: scoped }))[0]?.url,
    `${npm}${suffix}`,
  )
  const sameScope = { ...base, base: rows, baseScope: scoped, npmrc }
  assert.deepEqual(await run({ ...sameScope, baseNpmrc: npmrc }), [])
  assert.equal(
    (await run({ ...base, base: rows, baseNpmrcUnreadable: true }))[0]?.url,
    `${npm}${suffix}`,
  )
  assert.equal(
    (await run({ ...base, base: rows, baseNpmrc: `"@rollup:registry"=${scoped}\n` }))[0]?.url,
    `${npm}${suffix}`,
  )
  // An explicit tarball does not choose the metadata registry.
  const [id, , info, integrity] = row
  const manifest = data['@rollup/rollup-linux-x64-gnu'].versions['4.52.5']
  const scopeRow: Rows[string] = [id, manifest.dist.tarball.replace(npm, scoped), info, integrity]
  const scopedManifest = {
    versions: {
      [manifest.version]: { ...manifest, dist: { ...manifest.dist, tarball: scopeRow[1] } },
    },
  }
  const defaultPackument = await run({
    ...base,
    rows: { [rollup]: scopeRow },
    packument: scopedManifest,
    expectedRequest: `${npm}${suffix}`,
  })
  assert.equal(defaultPackument[0]?.url, `${npm}${suffix}`)
  const explicitRows = { [rollup]: scopeRow }
  assert.deepEqual(
    await run({ ...sameScope, base: explicitRows, rows: explicitRows, baseNpmrc: npmrc }),
    [],
  )
  // Removing a source exemption does not retroactively verify the historical row.
  const removedPin = await run({
    ...sameScope,
    base: explicitRows,
    baseNpmrc: npmrc,
    baseSources: [{ id, url: scopeRow[1], integrity }],
    rows: explicitRows,
    packument: scopedManifest,
  })
  assert.deepEqual(removedPin, [{ url: `${scoped}${suffix}`, authorization: null }])
  const oldScope = `${new URL(scoped).origin}/`
  const rebound = await run({
    ...base,
    base: explicitRows,
    rows: explicitRows,
    baseScope: oldScope,
    baseNpmrc: `@rollup:registry=${oldScope}\n`,
    npmrc,
  })
  assert.equal(rebound[0]?.url, `${scoped}${suffix}`)
  const overlapping = await run({
    rows: explicitRows,
    scope: oldScope,
    productScope: scoped,
    npmrc: `@rollup:registry=${oldScope}\n`,
    checkSettings: true,
    packument: scopedManifest,
    expectedRequest: `${oldScope}${suffix}`,
  })
  assert.deepEqual(overlapping, [{ url: `${oldScope}${suffix}`, authorization: null }])
  const pinned = { id, url: scopeRow[1], integrity: good.tslib![3] }
  assert.deepEqual(
    await run({
      ...base,
      npmrc,
      rows: { [rollup]: [id, pinned.url, info, pinned.integrity] },
      sources: [pinned],
    }),
    [],
  )
  const legacy: Rows[string] = [id, '', { os: 'linux', cpu: 'x64' }, integrity]
  await run({ base: {}, rows: { [rollup]: legacy }, expected: /info\.libc.*regenerate/ })
  assert.equal((await run({ base: rows, rows: { [rollup]: legacy } })).length, 1)
  // The Kit grants no legacy allowance: a Product takes its rows as new IDs.
  for (const known of [rows, undefined]) {
    await run({ kit: true, base: known, rows: { [rollup]: legacy }, expected: /info\.libc/ })
  }
  assert.equal((await run({ kit: true, base: { [rollup]: legacy }, rows })).length, 1)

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
  assert.deepEqual(await run({ ...base, npmrc, checkSettings: true }), [
    { url: `${scoped}${suffix}`, authorization: null },
  ])
  const embedded = redacted(/registry URL must not carry credentials or options in its path/)
  const unsafeRegistry = `${scoped.replace('https:', 'http:')}:_authToken=${sample}/`
  assert.deepEqual(await run({ ...base, scope: unsafeRegistry, expected: embedded }), [])
  assert.deepEqual(
    await run({
      ...base,
      npmrc: `@rollup:registry=${unsafeRegistry}\n`,
      checkSettings: true,
      expected: embedded,
    }),
    [],
  )
  for (const path of [`_auth=${sample}/`, `pkg:username=${sample}/`, ':misspelt=x/']) {
    assert.deepEqual(await run({ ...base, scope: scoped + path, expected: embedded }), [])
  }
  const unsafeCanonical = `${scoped}:_authToken=${sample}/../`
  const unsafeNpmrc = `@rollup:registry=${unsafeCanonical}\n`
  assert.deepEqual(
    await run({ ...base, npmrc: unsafeNpmrc, checkSettings: true, expected: embedded }),
    [],
  )
  for (const settings of [
    { baseScope: unsafeCanonical, baseNpmrc: npmrc },
    { baseNpmrc: unsafeNpmrc },
  ]) {
    assert.deepEqual(await run({ ...sameScope, ...settings }), [
      { url: `${scoped}${suffix}`, authorization: null },
    ])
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
  const ancestorAuth = `//${new URL(oldScope).host}/:_authToken=${reference}\n`
  const useAncestor = {
    ...scopedCase,
    scope: oldScope,
    productScope: scoped,
    npmrc: npmrc + ancestorAuth,
    checkSettings: true,
    packument: scopedManifest,
    env: { SCOPE_TOKEN: sample },
  }
  const withNearest = useAncestor.npmrc + credential('_authToken', `\${EXACT_TOKEN}`)
  const fallback = await run({ ...useAncestor, npmrc: withNearest })
  assert.ok(fallback[0]?.authorization === `Bearer ${sample}`, 'listed ancestor token was not used')
  const nearest = await run({
    ...useAncestor,
    npmrc: withNearest,
    env: { ...useAncestor.env, EXACT_TOKEN: 'nearest' },
  })
  assert.ok(nearest[0]?.authorization === 'Bearer nearest', 'nearest token did not win')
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
  // Bun also tries an explicit :80 key for a default-port HTTP registry.
  const host = new URL(oldScope).hostname
  for (const productScope of [oldScope, `https://${host}:80/`]) {
    const auth = `//${new URL(productScope).host}/:_authToken=${reference}\n`
    assert.deepEqual(
      await run({
        ...httpCase,
        productScope,
        npmrc: httpCase.npmrc + auth,
        expected: (error) =>
          error.message.includes(
            `registry credentials require HTTPS; it would also apply to ${http}`,
          ),
      }),
      [],
    )
  }
  const unrelated = 'https://unrelated.example.invalid/'
  const unrelatedAuth = `//${new URL(unrelated).host}/:_authToken=${reference}\n`
  assert.deepEqual(
    await run({
      ...httpCase,
      productScope: unrelated,
      npmrc: httpCase.npmrc + unrelatedAuth,
      env: { SCOPE_TOKEN: sample },
    }),
    [{ url: `${http}${suffix}`, authorization: null }],
  )
  // Verify the transport's independent guard even when the offline check is bypassed.
  const transport = await run({ ...insecureCredentials, checkSettings: false })
  assert.equal(transport[0]?.url, `${http}${suffix}`)
  assert.ok(transport[0]?.authorization === null, 'HTTP request must not carry Authorization')
}
