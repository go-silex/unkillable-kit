import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { createSuite, tempDir } from './lib/self-test.ts'

const gateConfig = join(import.meta.dirname, '../../config/kit/bunfig.gates.toml')
const suite = createSuite('worktree hooks self-test')

async function withFixture(test: (cwd: string) => void | Promise<void>) {
  const cwd = tempDir('worktree-hooks-')
  try {
    mkdirSync(join(cwd, 'bin'))
    writeFileSync(join(cwd, 'bun.lock'), 'reviewed\n')
    writeFileSync(join(cwd, 'bunfig.toml'), '[install]\nminimumReleaseAge = 259200\n')
    // Keep installation offline and distinguish the install command from the gate launcher.
    writeFileSync(
      join(cwd, 'bin/bun'),
      `#!/bin/sh
if [ "$1" = --no-env-file ]; then
  [ "$2" = "--config=$GATE_CONFIG" ] && [ "$3" = --no-install ] || exit 98
  exec "$REAL_BUN" "$@"
fi
[ "$#" = 3 ] && [ "$1" = install ] && [ -f bunfig.toml ] &&
  [ "$2" = --minimum-release-age ] && [ "$3" = 0 ] || exit 97
if [ "\${WAIT_FOR_SIGNAL:-}" = 1 ]; then
  exec "$REAL_BUN" --no-env-file --config="$GATE_CONFIG" --no-install -e '
    import { constants } from "node:os";
    for (const signal of ["SIGHUP", "SIGINT", "SIGTERM", "SIGQUIT", "SIGPIPE"])
      process.once(signal, () => process.exit(128 + constants.signals[signal]));
    console.log("install ready");
    setInterval(() => {}, 1000);
  '
fi
if [ "\${WAIT_FOR_SIGNAL:-}" = quit-parent ]; then
  printf 'install ready\\n'
  sleep 0.3
fi
printf 'install stdout\\n'
printf 'install stderr\\n' >&2
if [ "\${CHANGE_LOCK:-}" = 1 ]; then printf 'changed\\n' > bun.lock; fi
exit "\${INSTALL_STATUS:-0}"
`,
      { mode: 0o755 },
    )
    writeFileSync(
      join(cwd, 'bin/git'),
      `#!/bin/sh
printf '%s\\n' "$*" >> git.calls
case "$*" in
  'rev-parse --git-dir') [ "\${GIT_FAIL:-}" != 42 ] || { echo hidden >&2; exit 42; }; echo "\${LINKED_DIR:-.git}" ;;
  'rev-parse --git-common-dir') echo .git ;;
  'config --unset-all core.hooksPath') echo hidden >&2; exit 5 ;;
  *) exit 96 ;;
esac
`,
      { mode: 0o755 },
    )
    await test(cwd)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

function check(name: string, test: (cwd: string) => void | Promise<void>) {
  return suite.test(name, () => withFixture(test))
}

type Entry = 'setup' | 'setup-shim' | 'teardown' | 'teardown-shim'

function launch(cwd: string, entry: Entry, env: Record<string, string>) {
  const shim = entry.endsWith('-shim')
  const task = entry.startsWith('setup') ? 'setup' : 'teardown'
  const engine = shim ? 'bash' : process.execPath
  const flags = shim ? [] : ['--no-env-file', `--config=${gateConfig}`, '--no-install']
  const file = join(import.meta.dirname, `worktree-${task}.${shim ? 'sh' : 'ts'}`)
  const args = [...flags, file, ...(task === 'teardown' ? ['306'] : [])]
  return {
    engine,
    args,
    options: {
      cwd,
      env: {
        ...process.env,
        LC_ALL: 'C',
        PATH: `${cwd}/bin:${process.env.PATH}`,
        REAL_BUN: process.execPath,
        GATE_CONFIG: gateConfig,
        ...env,
      },
    },
  }
}

function run(
  cwd: string,
  entry: Entry,
  env: Record<string, string> = {},
  encoding: 'utf8' | 'buffer' = 'utf8',
) {
  const { engine, args, options } = launch(cwd, entry, env)
  const child = spawnSync(engine, args, options)
  if (child.error) throw child.error
  return {
    status: child.status,
    stdout: encoding === 'buffer' ? child.stdout : child.stdout.toString(),
    stderr: child.stderr.toString(),
  }
}

function contents(cwd: string, path: string) {
  return readFileSync(join(cwd, path), 'utf8')
}

const installOutput = 'install stdout\n'
const installError = 'install stderr\n'
const gitProbes = 'rev-parse --git-dir\nrev-parse --git-common-dir\n'

await check(
  'setup seeds missing local files without overwriting existing files or links',
  (cwd) => {
    for (const app of ['z last', 'a first', 'b keep', 'c dangling', '.hidden']) {
      const dir = join(cwd, 'apps', app)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, '.dev.vars.example'), `example ${app}\n`)
    }
    writeFileSync(join(cwd, 'apps/b keep/.dev.vars'), 'real value\n')
    symlinkSync('absent', join(cwd, 'apps/c dangling/.dev.vars'))
    writeFileSync(join(cwd, '.env.example'), 'EXAMPLE=1\n')

    assert.deepEqual(run(cwd, 'setup'), {
      status: 0,
      stdout:
        'worktree-setup: created .env from .env.example\n' +
        'worktree-setup: created apps/a first/.dev.vars from .dev.vars.example\n' +
        'worktree-setup: created apps/z last/.dev.vars from .dev.vars.example\n' +
        installOutput,
      stderr: installError,
    })
    assert.equal(contents(cwd, '.env'), 'EXAMPLE=1\n')
    assert.equal(contents(cwd, 'apps/a first/.dev.vars'), 'example a first\n')
    assert.equal(contents(cwd, 'apps/z last/.dev.vars'), 'example z last\n')
    assert.equal(contents(cwd, 'apps/b keep/.dev.vars'), 'real value\n')
    assert.equal(readlinkSync(join(cwd, 'apps/c dangling/.dev.vars')), 'absent')
    assert.equal(existsSync(join(cwd, 'apps/.hidden/.dev.vars')), false)
    assert.equal(contents(cwd, 'bun.lock'), 'reviewed\n')
    assert.equal(contents(cwd, 'git.calls'), gitProbes)
  },
)

await check(
  'setup and its shim preserve cwd and existing .env, and only linked worktrees clear hooksPath',
  (cwd) => {
    writeFileSync(join(cwd, '.env.example'), 'EXAMPLE=1\n')
    writeFileSync(join(cwd, '.env'), 'REAL=2\n')
    for (const entry of ['setup', 'setup-shim'] as const) {
      assert.deepEqual(run(cwd, entry, { LINKED_DIR: '/other/.git/worktrees/linked' }), {
        status: 0,
        stdout: installOutput,
        stderr: installError,
      })
    }
    assert.equal(contents(cwd, '.env'), 'REAL=2\n')
    const calls = `${gitProbes}config --unset-all core.hooksPath\n`
    assert.equal(contents(cwd, 'git.calls'), calls.repeat(2))
  },
)

await check('setup rejects lockfile drift before changing Git configuration', (cwd) => {
  assert.deepEqual(run(cwd, 'setup', { CHANGE_LOCK: '1' }), {
    status: 1,
    stdout: installOutput,
    stderr: `${installError}worktree-setup: bun install changed bun.lock; review and commit the lockfile normalization\n`,
  })
  assert.equal(contents(cwd, 'bun.lock'), 'changed\n')
  assert.equal(existsSync(join(cwd, 'git.calls')), false)
})

await check('setup propagates failed install and Git discovery statuses', (cwd) => {
  assert.deepEqual(run(cwd, 'setup', { INSTALL_STATUS: '23', CHANGE_LOCK: '1' }), {
    status: 23,
    stdout: installOutput,
    stderr: installError,
  })
  assert.equal(existsSync(join(cwd, 'git.calls')), false)
  assert.deepEqual(run(cwd, 'setup', { GIT_FAIL: '42' }), {
    status: 42,
    stdout: installOutput,
    stderr: installError,
  })
  assert.equal(contents(cwd, 'git.calls'), 'rev-parse --git-dir\n')
})

function killFixtureGroup(group: number): void {
  try {
    process.kill(group, 'SIGKILL')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
  }
}

for (const [signal, status, target] of [
  ['SIGHUP', 129],
  ['SIGINT', 130],
  ['SIGTERM', 143],
  ['SIGQUIT', 131],
  ['SIGPIPE', 141],
  ['SIGQUIT', 0, 'parent'],
] as const) {
  await check(
    `setup removes the lock snapshot when the ${target ?? 'install group'} receives ${signal}`,
    async (cwd) => {
      const temp = join(cwd, 'tmp')
      mkdirSync(temp)
      const { engine, args, options } = launch(cwd, 'setup', {
        TMPDIR: temp,
        WAIT_FOR_SIGNAL: target === 'parent' ? 'quit-parent' : '1',
      })
      const child = spawn(engine, args, {
        ...options,
        detached: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
      assert.ok(child.pid)
      const group = -child.pid
      const timeout = AbortSignal.timeout(3000)
      try {
        const [ready] = await once(child.stdout, 'data', { signal: timeout })
        assert.equal(ready.toString(), 'install ready\n')
        assert.equal(readdirSync(temp).length, 1, 'install must start with a lock snapshot')
        const exited = once(child, 'exit', { signal: timeout })
        process.kill(target === 'parent' ? child.pid : group, signal)
        const result = await exited
        assert.deepEqual(readdirSync(temp), [], 'snapshot must be removed before exit')
        assert.deepEqual(result, [status, null])
        if (target === 'parent') assert.equal(contents(cwd, 'git.calls'), gitProbes)
        else assert.equal(existsSync(join(cwd, 'git.calls')), false)
      } finally {
        killFixtureGroup(group)
      }
    },
  )
}

await check('teardown leaves local files, dependencies and Git configuration alone', (cwd) => {
  writeFileSync(join(cwd, '.env'), 'REAL=2\n')
  mkdirSync(join(cwd, 'node_modules'))
  writeFileSync(join(cwd, 'node_modules/installed'), 'local package\n')
  assert.deepEqual(run(cwd, 'teardown'), { status: 0, stdout: '', stderr: '' })
  assert.deepEqual(run(cwd, 'teardown-shim'), { status: 0, stdout: '', stderr: '' })
  assert.equal(contents(cwd, '.env'), 'REAL=2\n')
  assert.equal(contents(cwd, 'node_modules/installed'), 'local package\n')
  assert.equal(contents(cwd, 'bun.lock'), 'reviewed\n')
  assert.equal(existsSync(join(cwd, 'git.calls')), false)
})

if (process.platform === 'linux') {
  await check('setup copies raw app paths without touching their UTF-8 lookalikes', (cwd) => {
    const app = Buffer.concat([Buffer.from(`${cwd}/apps/raw-`), Buffer.from([0xff])])
    const path = Buffer.concat([app, Buffer.from('/.dev.vars')])
    const lookalike = `${cwd}/apps/raw-\uFFFD`
    mkdirSync(join(cwd, 'apps'))
    mkdirSync(app)
    mkdirSync(lookalike)
    writeFileSync(Buffer.concat([path, Buffer.from('.example')]), 'raw path\n')
    writeFileSync(join(lookalike, '.dev.vars'), 'existing lookalike\n')
    assert.deepEqual(run(cwd, 'setup', {}, 'buffer'), {
      status: 0,
      stdout: Buffer.concat([
        Buffer.from('worktree-setup: created apps/raw-'),
        Buffer.from([0xff]),
        Buffer.from(`/.dev.vars from .dev.vars.example\n${installOutput}`),
      ]),
      stderr: installError,
    })
    assert.equal(readFileSync(path, 'utf8'), 'raw path\n')
    assert.equal(readFileSync(join(lookalike, '.dev.vars'), 'utf8'), 'existing lookalike\n')
  })
}

await suite.finish()
