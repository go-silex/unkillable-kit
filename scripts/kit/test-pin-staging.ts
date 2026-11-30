import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { constants, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

type Decision = { sha: string; evaluated: string; source: string }

const root = join(import.meta.dirname, '../..')
const gatesConfig = join(root, 'config/kit/bunfig.gates.toml')
const config = 'config/product/staging-pin.json'
const enabled = '{"enabled":true}'
const tmp = mkdtempSync(join(tmpdir(), 'pin-staging.'))
const globalConfig = join(tmp, 'gitconfig')
const env: NodeJS.ProcessEnv = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
)
Object.assign(env, {
  GIT_CONFIG_GLOBAL: globalConfig,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_ALLOW_PROTOCOL: 'file',
})

function run(command: string, args: string[], cwd = tmp, extraEnv?: NodeJS.ProcessEnv) {
  const result = spawnSync(command, args, { cwd, env: { ...env, ...extraEnv }, encoding: 'utf8' })
  assert.ifError(result.error)
  return result
}

function git(...args: string[]): string {
  const result = run('git', args)
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`)
  return result.stdout.replace(/\n+$/, '')
}

function fixture(name: string) {
  const dir = join(tmp, name)
  const origin = join(dir, 'origin.git')
  const work = join(dir, 'work')
  const output = join(dir, 'output')
  let runner = join(dir, 'runner')
  const workGit = (...args: string[]) => git('-C', work, ...args)
  const runnerGit = (...args: string[]) => git('-C', runner, ...args)
  const stagingArgs = [`--git-dir=${origin}`, 'rev-parse', '--verify', 'refs/heads/staging']
  const staging = () => git(...stagingArgs)

  function write(cwd: string, path: string, contents: string): void {
    const file = join(cwd, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, contents)
  }

  git('init', '-q', '--bare', '-b', 'main', origin)
  git('clone', '-q', origin, work)
  workGit('config', 'user.name', 'Fixture')
  workGit('config', 'user.email', 'fixture@example.com')
  workGit('config', 'commit.gpgsign', 'false')
  write(work, 'shared.txt', 'base\n')
  workGit('add', 'shared.txt')
  workGit('commit', '-qm', 'base')
  const base = workGit('rev-parse', 'HEAD')
  workGit('push', '-q', 'origin', 'main')

  function commit(message: string): void {
    workGit('add', '--all')
    workGit('commit', '-qm', message)
  }

  function promote(contents?: string): string {
    workGit('switch', '-q', 'main')
    if (contents !== undefined) write(work, config, `${contents}\n`)
    write(work, 'shared.txt', 'promoted\n')
    commit('promoted source')
    const deploy = workGit('rev-parse', 'HEAD')
    workGit('push', '-q', 'origin', 'HEAD:refs/heads/deploy/main')
    return deploy
  }

  function checkout(label = 'runner'): void {
    runner = join(dir, label)
    git('clone', '-q', '--branch', 'deploy/main', origin, runner)
    writeFileSync(output, '')
  }

  function bun(script: string, args: string[], extraEnv: NodeJS.ProcessEnv) {
    return run(
      process.execPath,
      [
        '--no-env-file',
        `--config=${gatesConfig}`,
        '--no-install',
        join(import.meta.dirname, script),
        ...args,
      ],
      runner,
      extraEnv,
    )
  }

  const decide = () => bun('pin-staging.ts', [], { GITHUB_OUTPUT: output })

  function noPush(status: number, diagnostic: string, detail: string): void {
    const result = decide()
    const message = `${result.stdout}${result.stderr}`
    assert.equal(result.status, status, message)
    for (const expected of [diagnostic, detail]) {
      assert.ok(message.includes(expected), `Missing diagnostic ${expected}: ${message}`)
    }
    assert.equal(readFileSync(output, 'utf8').replace(/\n+$/, ''), '')
  }

  function readDecision(): Decision {
    const result = decide()
    assert.equal(result.status, 0, `${result.stdout}${result.stderr}`)
    const source = runnerGit('rev-parse', 'HEAD')
    const lines = readFileSync(output, 'utf8').replace(/\n$/, '').split('\n')
    assert.equal(lines.length, 2)
    assert.ok(lines[0]?.startsWith('push=') && lines[1]?.startsWith('staging='), lines.join('\n'))
    const sha = lines[0].slice('push='.length)
    const evaluated = lines[1].slice('staging='.length)
    const oid = new RegExp(`^[a-f0-9]{${source.length}}$`)
    assert.match(sha, oid)
    assert.match(evaluated, oid)
    assert.equal(evaluated, staging())
    return { sha, evaluated, source }
  }

  function push({ sha, evaluated, source }: Decision, extraEnv?: NodeJS.ProcessEnv) {
    // A command-line URL rewrite must reach the nested ls-remote just like the CI header.
    runnerGit('remote', 'set-url', 'origin', 'fixture://staging-origin')
    return bun('push-staging.ts', ['-c', `url.${origin}.insteadOf=fixture://staging-origin`], {
      STAGING: evaluated,
      SHA: sha,
      SOURCE: source,
      ...extraEnv,
    })
  }

  return {
    base,
    checkout,
    commit,
    noPush,
    promote,
    readDecision,
    runnerGit,
    staging,
    workGit,
    assertNoStaging: () => assert.notEqual(run('git', stagingArgs).status, 0),
    pushDecision() {
      const decision = readDecision()
      const result = push(decision)
      process.stdout.write(result.stdout)
      process.stderr.write(result.stderr)
      assert.equal(result.status, 0)
      assert.equal(staging(), decision.sha)
      return decision.sha
    },
    refusePush(decision: Decision, reason: string, extraEnv?: NodeJS.ProcessEnv): void {
      const result = push(decision, extraEnv)
      const message = `${result.stdout}${result.stderr}`
      assert.notEqual(result.status, 0, `Guarded push unexpectedly accepted: ${reason}`)
      assert.ok(message.includes(reason), message)
    },
    setStaging: (ref: string) => workGit('push', '-q', 'origin', `${ref}:refs/heads/staging`),
    writeWork: (path: string, contents: string) => write(work, path, contents),
    writeRunner: (path: string, contents: string) => write(runner, path, contents),
  }
}

let passed = 0
let failed = 0
function test(id: string, name: string, runCase: (f: ReturnType<typeof fixture>) => void): void {
  try {
    runCase(fixture(id))
    console.log(`PASS: ${name}`)
    passed++
  } catch (error) {
    console.error(`FAIL: ${name}: ${String(error)}`)
    failed++
  }
}

const cleanupSignals = [
  'SIGTERM',
  'SIGINT',
  'SIGHUP',
  'SIGQUIT',
  'SIGPIPE',
  'SIGUSR1',
  'SIGUSR2',
  'SIGALRM',
  'SIGVTALRM',
] as const

async function cancelsOrContinuesPush(
  signal: (typeof cleanupSignals)[number],
  target: 'group' | 'gate',
  expected: number,
): Promise<void> {
  const cwd = mkdtempSync(join(tmp, 'signal-'))
  const bin = join(cwd, 'bin')
  const scratch = join(cwd, 'tmp')
  const ready = join(cwd, 'push-started')
  mkdirSync(bin)
  mkdirSync(scratch)
  writeFileSync(
    join(bin, 'git'),
    `#!/bin/sh\n: > "$FIXTURE_READY"\nexec sleep ${target === 'group' ? 10 : 0.3}\n`,
    { mode: 0o755 },
  )
  const push = Bun.spawn(
    [
      process.execPath,
      '--no-env-file',
      `--config=${gatesConfig}`,
      '--no-install',
      join(import.meta.dirname, 'push-staging.ts'),
    ],
    {
      cwd,
      env: {
        ...env,
        FIXTURE_READY: ready,
        PATH: `${bin}:${env.PATH}`,
        TMPDIR: scratch,
        STAGING: '1',
        SHA: '2',
        SOURCE: '3',
      },
      detached: true,
      stdout: 'ignore',
      stderr: 'ignore',
    },
  )
  try {
    const deadline = Date.now() + 2000
    while (!existsSync(ready) && push.exitCode === null && Date.now() < deadline) {
      await Bun.sleep(10)
    }
    assert.ok(existsSync(ready), 'fixture never entered git push')
    assert.match(readdirSync(scratch).join('\n'), /^push-staging\./)
    process.kill(target === 'group' ? -push.pid : push.pid, signal)
    const code = await push.exited
    assert.deepEqual(readdirSync(scratch), [], 'temporary pre-push hook survived interruption')
    assert.equal(code, expected)
    assert.equal(push.signalCode, null, 'the gate must exit after cleanup')
  } finally {
    killFixtureGroup(push.pid)
    await push.exited
  }
}

function killFixtureGroup(pid: number): void {
  try {
    process.kill(-pid, 'SIGKILL')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
  }
}

try {
  // This global config also reaches receive-pack and upload-pack, unlike Git's -c options.
  writeFileSync(globalConfig, '[maintenance]\n\tauto = false\n[gc]\n\tauto = 0\n')

  test(
    'opt-out',
    'absent declaration on deploy/main opts out even if the worktree has one',
    (f) => {
      f.promote()
      f.setStaging(f.base)
      f.checkout()
      f.writeRunner(config, '{"enabled": true}\n')
      f.noPush(0, '::notice', config)
      assert.equal(f.staging(), f.base)
    },
  )

  test('invalid', 'invalid declaration fails closed', (f) => {
    f.promote('{"enabled":true,"extra":true}')
    f.setStaging(f.base)
    f.checkout()
    f.noPush(1, '::error', config)
    assert.equal(f.staging(), f.base)
  })

  test('malformed', 'malformed JSON is not normalized into an opt-in', (f) => {
    // A non-JSON whitespace prefix cannot be trimmed away into a valid declaration.
    f.promote(`\u00a0${enabled}`)
    f.setStaging(f.base)
    f.checkout()
    f.noPush(1, '::error', config)
    assert.equal(f.staging(), f.base)
  })

  test('missing-staging', 'missing staging fails without creating it', (f) => {
    f.promote(enabled)
    f.checkout()
    f.noPush(1, 'staging does not exist', 'Manual sync')
    f.assertNoStaging()
  })

  test('contained', 'equal and strictly contained source commits do not move staging', (f) => {
    const deploy = f.promote(enabled)
    f.setStaging(deploy)
    f.checkout()
    f.noPush(0, '::notice', 'already contained')
    f.writeWork('later.txt', 'later\n')
    f.commit('later staging change')
    f.setStaging('HEAD')
    const stage = f.staging()
    f.checkout('later-runner')
    f.noPush(0, '::notice', 'already contained')
    assert.equal(f.staging(), stage)
  })

  test(
    'fast-forward',
    'staging fast-forwards directly to deploy/main despite a suffix-matching ref',
    (f) => {
      const deploy = f.promote(enabled)
      f.setStaging(f.base)
      f.workGit('push', '-q', 'origin', `${f.base}:refs/heads/zz/refs/heads/deploy/main`)
      f.checkout()
      assert.equal(f.pushDecision(), deploy)
    },
  )

  test(
    'concurrent-advance',
    'guarded push refuses a staging tip advanced after evaluation',
    (f) => {
      f.writeWork('intermediate.txt', 'intermediate\n')
      f.commit('intermediate source commit')
      const advanced = f.workGit('rev-parse', 'HEAD')
      const deploy = f.promote(enabled)
      f.setStaging(f.base)
      f.checkout()
      const decision = f.readDecision()
      assert.equal(decision.sha, deploy)
      // The new remote tip is an ancestor of the proposed push: plain Git would accept it.
      f.setStaging(advanced)
      const stage = f.staging()
      f.refusePush(decision, 'staging changed or was deleted')
      assert.equal(f.staging(), stage)
    },
  )

  test('preload', 'staging pre-push rejects a stale tip despite an inherited Bun preload', (f) => {
    f.writeWork('intermediate.txt', 'intermediate\n')
    f.commit('intermediate source commit')
    const advanced = f.workGit('rev-parse', 'HEAD')
    f.promote(enabled)
    f.setStaging(f.base)
    f.checkout()
    const decision = f.readDecision()
    f.setStaging(advanced)
    f.writeRunner('preload.ts', 'if (process.argv.includes("--pre-push")) process.exit(0)\n')
    f.refusePush(decision, 'staging changed or was deleted', {
      BUN_OPTIONS: '--preload=./preload.ts',
      BUN_CONFIG_HOOK_SENTINEL: 'inherited',
    })
    assert.equal(f.staging(), advanced)
  })

  test(
    'concurrent-deletion',
    'guarded push refuses to recreate staging after concurrent deletion',
    (f) => {
      f.promote(enabled)
      f.setStaging(f.base)
      f.checkout()
      const decision = f.readDecision()
      f.workGit('push', '-q', 'origin', '--delete', 'staging')
      f.refusePush(decision, 'staging changed or was deleted')
      f.assertNoStaging()
    },
  )

  test(
    'concurrent-promotion',
    'guarded push refuses a source superseded by a promotion that removes opt-in',
    (f) => {
      f.promote(enabled)
      f.setStaging(f.base)
      f.checkout()
      const decision = f.readDecision()
      f.workGit('rm', '-q', config)
      f.promote()
      f.refusePush(decision, 'deploy/main changed after evaluation; nothing written')
      assert.equal(f.staging(), f.base)
    },
  )

  test(
    'identical-tree',
    'identical-tree merge keeps both parents in order and fast-forwards staging',
    (f) => {
      f.workGit('switch', '-q', '--detach', f.base)
      f.workGit('commit', '-qm', 'old staging tip', '--allow-empty')
      const oldStage = f.workGit('rev-parse', 'HEAD')
      f.workGit('switch', '-q', 'main')
      f.writeWork('previous.txt', 'previous release\n')
      f.commit('previous promoted source')
      const previous = f.workGit('rev-parse', 'HEAD')
      const sync = f.workGit(
        'commit-tree',
        `${previous}^{tree}`,
        '-p',
        oldStage,
        '-p',
        previous,
        '-m',
        'earlier staging sync',
      )
      f.setStaging(sync)
      const deploy = f.promote(enabled)
      const stage = f.staging()
      f.checkout()
      const sha = f.pushDecision()
      assert.equal(f.runnerGit('show', '-s', '--format=%P', sha), `${stage} ${deploy}`)
      assert.equal(
        f.runnerGit('rev-parse', `${sha}^{tree}`),
        f.runnerGit('rev-parse', `${deploy}^{tree}`),
      )
      f.runnerGit('merge-base', '--is-ancestor', stage, sha)
      assert.equal(
        f.runnerGit('show', '-s', '--format=%ae', sha),
        '41898282+github-actions[bot]@users.noreply.github.com',
      )
      assert.equal(
        f.runnerGit('show', '-s', '--format=%s', sha),
        `chore(staging): pin deploy/main ${deploy.slice(0, 12)}`,
      )
      assert.equal(f.runnerGit('rev-parse', 'HEAD'), deploy)
      assert.equal(f.runnerGit('status', '--porcelain'), '')
      const body = f.runnerGit('show', '-s', '--format=%B', sha)
      assert.match(body, new RegExp(`${stage}[\\s\\S]*${deploy}`))
    },
  )

  test('own-content', 'a clean merge with staging-only content fails without writing', (f) => {
    f.promote(enabled)
    f.workGit('switch', '-q', '--detach', f.base)
    f.writeWork('custom.txt', 'staging only\n')
    f.commit('staging content')
    f.setStaging('HEAD')
    const stage = f.staging()
    f.checkout()
    f.noPush(1, 'staging carries content of its own', 'Manual sync')
    assert.equal(f.staging(), stage)
  })

  test('conflict', 'merge conflicts name the paths and leave staging unchanged', (f) => {
    f.promote(enabled)
    f.workGit('switch', '-q', '--detach', f.base)
    f.writeWork('shared.txt', 'staging only\n')
    f.commit('staging conflict')
    f.setStaging('HEAD')
    const stage = f.staging()
    f.checkout()
    f.noPush(1, 'conflicts: "shared.txt"', 'Manual sync')
    assert.equal(f.staging(), stage)
  })
  const signalCases = [
    ...cleanupSignals.map(
      (signal) =>
        [
          signal,
          'group',
          128 + constants.signals[signal],
          `${signal} removes the temporary pre-push hook before exiting`,
        ] as const,
    ),
    ['SIGPIPE', 'gate', 141, 'SIGPIPE sent only to the gate still removes the pre-push hook'],
    ['SIGQUIT', 'gate', 0, 'SIGQUIT sent only to the gate leaves git push running'],
  ] as const
  for (const [signal, target, expected, name] of signalCases) {
    try {
      await cancelsOrContinuesPush(signal, target, expected)
      console.log(`PASS: ${name}`)
      passed++
    } catch (error) {
      console.error(`FAIL: ${name}: ${String(error)}`)
      failed++
    }
  }
} finally {
  rmSync(tmp, { recursive: true, force: true })
}

console.log(`pin-staging self-test: ${passed} passed, ${failed} failed`)
process.exitCode = failed ? 1 : 0
