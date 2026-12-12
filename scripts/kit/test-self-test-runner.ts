import assert from 'node:assert/strict'
import { mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createSuite, run, tempDir } from './lib/self-test'

const kitRoot = resolve(import.meta.dir, '../..')
const suite = createSuite('self-test runner')

function probe(code: string, finish = 'await suite.finish();') {
  return run(
    process.execPath,
    [
      '--no-env-file',
      `--config=${join(kitRoot, 'config/kit/bunfig.gates.toml')}`,
      '-e',
      `import assert from 'node:assert/strict';
import { createSuite } from ${JSON.stringify(join(import.meta.dir, 'lib/self-test.ts'))};
const suite = createSuite('probe');
${code}
${finish}`,
    ],
    { mergeOutput: true },
  )
}

suite.test('a suspended callback completes before PASS and summary', () => {
  const result = probe(`suite.test('async pass', async () => {
  await Bun.sleep(5);
  assert.equal(2 * 2, 4);
  console.log('assertion executed');
});`)
  assert.equal(result.code, 0, result.stdout)
  assert.equal(result.stdout, 'assertion executed\nPASS: async pass\nprobe: 1 passed, 0 failed\n')
})

suite.test('a rejected assertion prints FAIL, never PASS, and exits 1', () => {
  const result = probe(`suite.test('async fail', async () => {
  await Bun.sleep(5);
  assert.fail('intentional assertion failure');
});`)
  assert.equal(result.code, 1, result.stdout)
  assert.match(result.stdout, /^FAIL: async fail$/m)
  assert.match(result.stdout, /intentional assertion failure/)
  assert.doesNotMatch(result.stdout, /^PASS:/m)
  assert.ok(result.stdout.endsWith('probe: 0 passed, 1 failed\n'), result.stdout)
})

suite.test('a skip is neither a pass nor a failure', () => {
  const result = probe(`suite.skip('unsupported fixture');`)
  assert.equal(result.code, 0, result.stdout)
  assert.equal(result.stdout, 'SKIP: unsupported fixture\nprobe: 0 passed, 0 failed, 1 skipped\n')
})

suite.test('an unsettled callback cannot exit green without a summary', () => {
  const result = probe(
    "suite.test('never settles', async () => { await new Promise(() => {}); });",
    'suite.finish();',
  )
  assert.equal(result.code, 1, result.stdout)
  assert.equal(result.stdout, 'FAIL: probe: 1 unsettled case(s); no summary\n')
})

suite.test('omitting finish fails even when every case settled', () => {
  const result = probe("suite.test('sync pass', () => {});", '')
  assert.equal(result.code, 1, result.stdout)
  assert.equal(result.stdout, 'PASS: sync pass\nFAIL: probe: finish() was not called; no summary\n')
})

suite.test('lifecycle workers accept a symlinked TMPDIR but reject a different cwd', () => {
  const root = tempDir('lifecycle-test-')
  try {
    const physical = join(root, 'physical')
    const alias = join(root, 'alias')
    mkdirSync(physical)
    symlinkSync(physical, alias)
    const entry = join(root, 'probe.ts')
    writeFileSync(
      entry,
      `import assert from 'node:assert/strict'
import { dirname } from 'node:path'
import { lifecycleFixtures } from ${JSON.stringify(join(import.meta.dir, 'lib/lifecycle-self-test.ts'))}
await lifecycleFixtures(import.meta.path, ${JSON.stringify(kitRoot)}, 'probe', (tmp, suite) => {
  suite.test('physical worker directory', () => {
    assert.equal(dirname(tmp), ${JSON.stringify(physical)})
    assert.equal(tmp, process.cwd())
  })
})`,
    )
    const args = [
      '--no-env-file',
      `--config=${join(kitRoot, 'config/kit/bunfig.gates.toml')}`,
      '--no-install',
      entry,
    ]
    const result = run(process.execPath, args, { env: { ...process.env, TMPDIR: alias } })
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stdout, /^PASS: physical worker directory$/m)
    assert.deepEqual(readdirSync(physical), [])

    const wrong = run(process.execPath, [...args, '--fixture-worker', physical], { cwd: root })
    assert.notEqual(wrong.code, 0)
    assert.match(wrong.stderr, /fixture worker requires its own cwd/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

await suite.finish()
