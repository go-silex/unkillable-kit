// This executable replaces Bun at the hook boundary. The wrappers themselves still run with
// real Bun; the selector and two lanes leave marks to prove their actual ordering.
export const fakeBun = String.raw`
import assert from 'node:assert/strict'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const env = process.env
const argv = process.argv.slice(2)
const script = argv[3]
if (script === 'scripts/kit/pre-push-validate.ts' || script === 'scripts/kit/deny-upstream-push.ts') {
  const child = Bun.spawn([env.REAL_BUN, ...argv], { stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' })
  process.exit(await child.exited)
}
const processors = env.FIXTURE_PROCESSORS ?? '8'
const selecting = env.FIXTURE_SELECT ?? '0'
const mark = (name) => writeFileSync(join(env.MEET, name), '')
const marked = (name) => existsSync(join(env.MEET, name))
if (argv[0] === 'run') {
  const name = argv[1].slice('validate:'.length)
  assert.ok(name === 'full' || name === 'tooling', argv.join(' '))
  const head = Bun.spawnSync(['git', 'rev-parse', 'HEAD']).stdout.toString().trimEnd()
  const refs = env.FIXTURE_REFS ? Array.from({length: Number(env.FIXTURE_REFS)}, (_, i) => 'bulk-' + i) : [env.FIXTURE_REF]
  const updates = refs.map(ref => 'refs/heads/main ' + head + ' refs/heads/' + ref + ' ' + '0'.repeat(40)).join('\n')
  assert.deepEqual(argv, name === 'full' && env.GITHUB_ACTIONS !== 'true' && refs.length <= 1 && Buffer.byteLength(updates) <= 1024 && Buffer.byteLength(env.PUSH_URL) <= 256
    ? ['run', 'validate:full', '--', '--local-pre-push', env.PUSH_URL, Buffer.from(updates).toString('base64')]
    : ['run', 'validate:' + name])
  const other = name === 'full' ? 'tooling' : 'full'
  console.log('fixture ' + name + ' lane starts')
  mark(name)
  assert.ok(marked('selected'), 'lane started before selector ended')
  if (env.FIXTURE_LANE_CPUS) {
    for (let i = 0; i < 100 && !marked(other); i++) await Bun.sleep(30)
    assert.ok(marked(other), 'the ' + other + ' lane did not start while this one ran')
  } else if (selecting === '0' && name === 'full') {
    await Bun.sleep(300)
    assert.ok(!marked('tooling'), 'fixture full lane overlapped the tooling lane')
  } else if (selecting === '0') {
    assert.ok(marked('full.ended'), 'fixture tooling lane ran before full ended')
  }
  console.error('fixture ' + name + ' lane warns')
  console.log('fixture ' + name + ' lane ran')
  if (env.FIXTURE_LANE_CPUS) {
    if (env.FIXTURE_REAL_TASKSET) {
      // Check the view of a grandchild, not just the taskset arguments at launch.
      const probe = Bun.spawnSync([env.REAL_BUN, '-e', 'console.log(require("node:os").availableParallelism())'])
      assert.equal(probe.exitCode, 0)
      assert.equal(Number(probe.stdout.toString()), name === 'full' ? 8 : 4)
    }
    writeFileSync(join(env.MEET, name + '.cpus'), env.FIXTURE_LANE_CPUS)
  }
  writeFileSync(join(env.MEET, name + '.workers'), env.VITEST_MAX_WORKERS ?? '')
  mark(name + '.ended')
  process.exit(Number(env['FIXTURE_' + name.toUpperCase()] ?? 0))
}
if (argv[0] === '-e') {
  if (env.FIXTURE_REAL_BUN) {
    const child = Bun.spawn([env.REAL_BUN, ...argv], { stdout: 'inherit', stderr: 'inherit' })
    process.exit(await child.exited)
  }
  if (processors === 'fail') process.exit(66)
  console.log(processors)
  process.exit(0)
}
assert.deepEqual(argv, ['--no-env-file', '--config=config/kit/bunfig.gates.toml', '--no-install',
  'scripts/kit/select-tooling.ts', '--pre-push', env.PUSH_URL])
const head = Bun.spawnSync(['git', 'rev-parse', 'HEAD']).stdout.toString().trimEnd()
const refs = env.FIXTURE_REFS ? Array.from({length: Number(env.FIXTURE_REFS)}, (_, i) => 'bulk-' + i) : [env.FIXTURE_REF]
assert.equal(await Bun.stdin.text(), refs.map(ref => 'refs/heads/main ' + head + ' refs/heads/' + ref + ' ' + '0'.repeat(40)).join('\n') + '\n')
assert.ok(marked('scanned'), 'selector started before the secret scan ended')
await Bun.sleep(300)
assert.ok(!marked('full') && !marked('tooling'), 'a lane started before the selector ended')
mark('selected')
if (selecting === '3') console.log('tooling lane: skip')
process.exit(Number(selecting))
`

// Synthetic masks exercise sparse CPU lists even on single-CPU runners. Real-mask probes
// delegate both inspection and pinning to taskset while retaining the lane's observed list.
export const fakeTaskset = `#!/bin/sh
if [ "$1" = '-pc' ]; then
  if [ -n "$FIXTURE_REAL_TASKSET" ]; then exec "$FIXTURE_REAL_TASKSET" "$@"; fi
  printf 'fixture affinity: %s\\n' "\${FIXTURE_AFFINITY-0-7}"
  exit 0
fi
[ "$1" = '-c' ] || exit 1
export FIXTURE_LANE_CPUS="$2"
if [ -n "$FIXTURE_REAL_TASKSET" ]; then exec "$FIXTURE_REAL_TASKSET" "$@"; fi
shift 2
exec "$@"
`
