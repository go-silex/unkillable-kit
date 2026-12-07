import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import { hermeticGitEnv } from './hermetic-git'
import { run, tempDir } from './self-test'

const bun = process.execPath
const laneWrapper = '.lefthook/pre-push/validate.sh'
const laneScript = 'scripts/kit/pre-push-validate.ts'

function put(tree: string, path: string, content: string, mode?: number) {
  const target = join(tree, path)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, content, { mode })
}
// This executable replaces Bun at the hook boundary. The wrappers themselves still run with
// real Bun; the selector and two lanes leave marks to prove their actual ordering.
const fakeBun = String.raw`
import assert from 'node:assert/strict'
import { appendFileSync, existsSync, writeFileSync } from 'node:fs'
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
  assert.deepEqual(argv, ['run', 'validate:' + name])
  const other = name === 'full' ? 'tooling' : 'full'
  console.log('fixture ' + name + ' lane starts')
  appendFileSync(join(env.MEET, 'invocations'), name + '\n')
  mark(name)
  assert.ok(marked('selected'), 'lane started before selector ended')
  if (selecting === '0' && /^[0-9]+$/.test(processors) && Number(processors) >= 8) {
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
  mark(name + '.ended')
  process.exit(Number(env['FIXTURE_' + name.toUpperCase()] ?? 0))
}
if (argv[0] === '-e') {
  const actual = Bun.spawnSync([env.REAL_BUN, '--preload', join(env.MEET, '..', 'processors.cjs'), ...argv])
  assert.equal(actual.exitCode, 0)
  assert.equal(actual.stdout.toString().trim(), '137', 'processor probe must read available parallelism')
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
assert.equal(await Bun.stdin.text(), env.FIXTURE_INPUT ?? 'refs/heads/main ' + head + ' refs/heads/' + env.FIXTURE_REF + ' ' + '0'.repeat(40) + '\n')
assert.ok(marked('scanned') || env.FIXTURE_SKIP_SCAN === '1', 'selector started before the secret scan ended')
await Bun.sleep(300)
assert.ok(!marked('full') && !marked('tooling'), 'a lane started before the selector ended')
mark('selected')
if (selecting === '3') console.log(env.FIXTURE_DECISION ?? 'tooling lane: skip')
process.exit(Number(selecting))
`

export function createPrePushProbe(root: string, tmp: string) {
  const pushUrl = join(tmp, "remote's.git")
  const probe = join(tmp, 'push-probe')
  const meet = join(tmp, 'meet')
  const fixtureBin = join(tmp, 'bin')
  const env = Object.assign(hermeticGitEnv(), {
    PATH: [fixtureBin, join(root, 'node_modules/.bin'), process.env.PATH].join(delimiter),
    PUSH_URL: pushUrl,
    MEET: meet,
    REAL_BUN: bun,
  })
  const git = (...args: string[]) => {
    const result = run('git', args, { cwd: probe, env, mergeOutput: true })
    assert.equal(result.code, 0, result.stdout)
    return result.stdout.trimEnd()
  }
  mkdirSync(probe)
  git('init', '-q', '--template=', '--initial-branch=main', '--bare', pushUrl)
  git('init', '-q', '--template=', '--initial-branch=main')
  const tree = git('mktree')
  const head = git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit-tree',
    tree,
    '-m',
    'init',
  )
  git('update-ref', 'refs/heads/main', head)
  git('push', '-q', pushUrl, 'main')
  for (const path of [
    'lefthook.yml',
    laneWrapper,
    '.lefthook/pre-push/deny-upstream.sh',
    laneScript,
    'scripts/kit/deny-upstream-push.ts',
    'scripts/kit/lib/physical-path.ts',
    'config/kit/bunfig.gates.toml',
  ]) {
    const target = join(probe, path)
    mkdirSync(dirname(target), { recursive: true })
    cpSync(join(root, path), target)
  }
  put(
    probe,
    '.lefthook/pre-push/trufflehog.sh',
    `#!/usr/bin/env bash
sleep "\${FIXTURE_SCAN_HOLD:-0}"
: >"\${MEET}/scanned"
`,
    0o755,
  )
  put(tmp, 'processors.cjs', "require('node:os').availableParallelism = () => 137\n")
  put(tmp, 'fake-bun.ts', fakeBun)
  put(
    tmp,
    'bin/bun',
    `#!/usr/bin/env bash\nexec "$REAL_BUN" "\${MEET%/*}/fake-bun.ts" "$@"\n`,
    0o755,
  )
  const realGit = Bun.which('git')
  assert.ok(realGit)
  put(
    tmp,
    'bin/git',
    `#!/usr/bin/env bash
if [[ "\${FIXTURE_PLANT_BUN:-}" = 1 && "$1 $2 $3" = 'rev-parse --verify HEAD^{commit}' ]]; then
  mkdir -p "$MEET/../early"
  printf '#!/usr/bin/env bash\\nexit 91\\n' >"$MEET/../early/bun"
  chmod +x "$MEET/../early/bun"
fi
exec "${realGit}" "$@"
`,
    0o755,
  )
  const installed = run('lefthook', ['install'], { cwd: probe, env, mergeOutput: true })
  assert.equal(installed.code, 0, installed.stdout)

  const push = (ref: string, accepted: boolean, overrides = {}, prefix: string[] = []) => {
    rmSync(meet, { recursive: true, force: true })
    mkdirSync(meet)
    const args = [...prefix, 'git', 'push', pushUrl, `main:${ref}`]
    const result = run(args[0], args.slice(1), {
      cwd: probe,
      env: { ...env, FIXTURE_REF: ref, ...overrides },
      mergeOutput: true,
    })
    assert.equal(result.code === 0, accepted, result.stdout)
    return result.stdout
  }
  const fullBlock = 'fixture full lane starts\nfixture full lane warns\nfixture full lane ran\n'
  const toolingBlock =
    'fixture tooling lane starts\nfixture tooling lane warns\nfixture tooling lane ran\n'
  const summary = (fullCode: number, toolingCode: number) =>
    `pre-push: validate:full exit ${fullCode}, validate:tooling exit ${toolingCode}`
  const assertOutput = (out: string, text: string) => assert.ok(out.includes(text), out)
  return {
    pushUrl,
    probe,
    meet,
    fixtureBin,
    env,
    git,
    tree,
    head,
    push,
    fullBlock,
    toolingBlock,
    summary,
    assertOutput,
  }
}

export function checkPrePushDispatch(root: string) {
  const tmp = tempDir('cp-bar-dispatch-')
  try {
    const { push, meet, summary, assertOutput } = createPrePushProbe(root, tmp)
    const out = push('core-dispatch', false, {
      FIXTURE_TOOLING: '1',
      FIXTURE_PROCESSORS: '7',
      FIXTURE_SKIP_SCAN: '1',
      LEFTHOOK: '1',
    })
    assertOutput(out, summary(0, 1))
    assert.ok(existsSync(join(meet, 'full.ended')), out)
    assert.ok(existsSync(join(meet, 'tooling.ended')), out)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}
