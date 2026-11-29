import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import { createSuite, run } from './lib/self-test'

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

await suite.finish()
