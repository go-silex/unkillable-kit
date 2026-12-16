// This executable replaces Bun at the hook boundary. The wrappers themselves still run with
// real Bun; the selector and two lanes leave marks to prove their actual ordering.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { run } from './self-test'

export const fakeBun = String.raw`
import assert from 'node:assert/strict'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const env = process.env
const argv = process.argv.slice(2)
const script = argv[3]
if (script === 'scripts/kit/pre-push-validate.ts' || script === 'scripts/kit/deny-upstream-push.ts') {
  if (script === 'scripts/kit/pre-push-validate.ts' && env.FIXTURE_DEST_CLEAN !== undefined)
    assert.equal(env.KIT_LOCAL_PUSH_DEST_CLEAN, env.FIXTURE_DEST_CLEAN)
  const child = Bun.spawn([env.REAL_BUN, ...argv], { stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' })
  process.exit(await child.exited)
}
const processors = env.FIXTURE_PROCESSORS ?? '8'
const selecting = env.FIXTURE_SELECT ?? '0'
const mark = (name) => writeFileSync(join(env.MEET, name), '')
const marked = (name) => existsSync(join(env.MEET, name))
if (argv[0] === 'run') {
  assert.equal(env.KIT_LOCAL_PUSH_DEST_CLEAN, undefined, 'destination proof leaked into lane environment')
  const name = argv[1].slice('validate:'.length)
  assert.ok(name === 'full' || name === 'tooling', argv.join(' '))
  const head = Bun.spawnSync(['git', 'rev-parse', 'HEAD']).stdout.toString().trimEnd()
  const refs = env.FIXTURE_REFS ? Array.from({length: Number(env.FIXTURE_REFS)}, (_, i) => 'bulk-' + i) : [env.FIXTURE_REF]
  const updates = refs.map(ref => 'refs/heads/main ' + head + ' refs/heads/' + ref + ' ' + '0'.repeat(40)).join('\n')
  assert.deepEqual(argv, name === 'full' && env.FIXTURE_NO_LOCAL !== '1' && env.GITHUB_ACTIONS !== 'true' && refs.length <= 1 && Buffer.byteLength(updates) <= 1024
    ? ['run', 'validate:full', '--', '--local-pre-push', 'origin', Buffer.from(updates).toString('base64')]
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
  'scripts/kit/select-tooling.ts', '--pre-push', 'origin'])
if (env.FIXTURE_DEST_CLEAN !== undefined) assert.equal(env.KIT_LOCAL_PUSH_DEST_CLEAN, env.FIXTURE_DEST_CLEAN)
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

export function checkDirectPushHooks({
  tmp,
  meet,
  probe,
  env,
  head,
  pushUrl,
  bun,
  cli,
  laneScript,
}: {
  tmp: string
  meet: string
  probe: string
  env: NodeJS.ProcessEnv
  head: string
  pushUrl: string
  bun: string
  cli: string[]
  laneScript: string
}) {
  const tempAlias = join(tmp, process.platform === 'linux' ? 'temp-\uFFFD' : 'temp-valid')
  mkdirSync(tempAlias)
  const directWithTemp = (
    setup: string,
    processors: string,
    destination: string | null = pushUrl,
    invalid = false,
  ) => {
    rmSync(meet, { recursive: true, force: true })
    mkdirSync(meet)
    writeFileSync(join(meet, 'scanned'), '')
    return run(
      'bash',
      [
        '-c',
        `unset TMPDIR TMP TEMP; ${setup}; shift; ${invalid ? `set -- "$@" $'ignored-url-\\xff';` : ''} exec "$@"`,
        'fixture',
        tmp,
        bun,
        ...cli,
        laneScript,
        'origin',
        ...(destination === null ? [] : [destination]),
      ],
      {
        cwd: probe,
        env: {
          ...env,
          FIXTURE_REF: 'temp-output',
          FIXTURE_PROCESSORS: processors,
          KIT_LOCAL_PUSH_DEST_CLEAN: '0',
          FIXTURE_NO_LOCAL: '1',
        },
        stdin: `refs/heads/main ${head} refs/heads/temp-output ${'0'.repeat(40)}\n`,
      },
    )
  }
  const fallback = directWithTemp('export TMP="$1/missing-tmp" TEMP="$1/missing-temp"', '8')
  assert.equal(fallback.code, 0, fallback.stdout + fallback.stderr)
  assert.ok(existsSync(join(meet, 'full.ended')) && existsSync(join(meet, 'tooling.ended')))
  for (const [destination, invalid] of [
    [null, false],
    ['x'.repeat(513), false],
    [null, true],
  ] as const) {
    const fullOnly = directWithTemp(':', '7', destination, invalid)
    assert.equal(fullOnly.code, 0, fullOnly.stdout + fullOnly.stderr)
    assert.ok(existsSync(join(meet, 'full.ended')) && existsSync(join(meet, 'tooling.ended')))
  }
  const rejected = directWithTemp(`export TMPDIR="$1/temp-"$'\\xff'`, '8')
  assert.equal(rejected.code, 1, rejected.stdout + rejected.stderr)
  assert.ok(rejected.stdout.includes('non-UTF-8 path in TMPDIR'), rejected.stdout)
  assert.ok(!(existsSync(join(meet, 'full')) || existsSync(join(meet, 'tooling'))))
  if (process.platform === 'linux') {
    const linkedTemp = directWithTemp(
      `raw="$1/linked-target-"$'\\xff'; mkdir "$raw"; ln -s "$raw" "$1/linked-temp"; export TMPDIR="$1/linked-temp"`,
      '8',
    )
    assert.equal(linkedTemp.code, 1, linkedTemp.stdout + linkedTemp.stderr)
    assert.ok(
      linkedTemp.stdout.includes(`non-UTF-8 path in ${join(tmp, 'linked-temp')}`),
      linkedTemp.stdout,
    )
    assert.ok(!(existsSync(join(meet, 'full')) || existsSync(join(meet, 'tooling'))))
  }
  const sequential = directWithTemp(`export TMPDIR="$1/temp-"$'\\xff'`, '7')
  assert.equal(sequential.code, 0, sequential.stdout + sequential.stderr)
  const parallel = directWithTemp(
    `export TMPDIR="$1/${process.platform === 'linux' ? 'temp-�' : 'temp-valid'}" TMP="$1/temp-"$'\\xff'`,
    '8',
  )
  assert.equal(parallel.code, 0, parallel.stdout + parallel.stderr)
  assert.deepEqual(readdirSync(tempAlias), [], 'temporary lane output is cleaned up')
}

export function checkDestinationProof({
  probe,
  meet,
  env,
  head,
  pushUrl,
}: {
  probe: string
  meet: string
  env: NodeJS.ProcessEnv
  head: string
  pushUrl: string
}) {
  const secretUrl = `https://${['user', 'secret'].join(':')}@github.com/org/repo.git`
  const wrapper = join(probe, '.lefthook/pre-push/validate.sh')
  const config = (url: string) => {
    const result = run('git', ['remote', 'set-url', 'origin', url], { cwd: probe, env })
    assert.equal(result.code, 0, result.stderr)
  }
  const check = (remote: string, clean: boolean, override: NodeJS.ProcessEnv = {}) => {
    rmSync(meet, { recursive: true, force: true })
    mkdirSync(meet)
    writeFileSync(join(meet, 'scanned'), '')
    if (remote !== 'origin') writeFileSync(join(meet, 'selected'), '')
    const result = run('bash', [wrapper, remote], {
      cwd: probe,
      env: {
        ...env,
        ...override,
        KIT_LOCAL_PUSH_DEST_CLEAN: '1',
        FIXTURE_DEST_CLEAN: clean ? '1' : '0',
        FIXTURE_NO_LOCAL: clean ? '0' : '1',
        FIXTURE_REF: 'proof',
        FIXTURE_PROCESSORS: '7',
      },
      stdin: `refs/heads/main ${head} refs/heads/proof ${'0'.repeat(40)}\n`,
    })
    assert.equal(result.code, 0, result.stdout + result.stderr)
    assert.ok(!`${result.stdout}${result.stderr}`.includes('user:secret'))
    assert.ok(existsSync(join(meet, 'full.ended')) && existsSync(join(meet, 'tooling.ended')))
  }
  check('origin', true)
  check('origin', false, {
    GIT_CONFIG_PARAMETERS: "'remote.origin.pushurl'='https://github.com/fork/product.git'",
  })
  check('origin', false, {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'remote.origin.pushurl',
    GIT_CONFIG_VALUE_0: 'https://github.com/fork/product.git',
  })
  check(secretUrl, false)
  config(secretUrl)
  check('origin', false)
  config(pushUrl)
}
