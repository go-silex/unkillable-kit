import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { constants } from 'node:os'
import { join } from 'node:path'

const stagingRef = 'refs/heads/staging'
const sourceRef = 'refs/heads/deploy/main'

function refuse(message: string): never {
  console.error(message)
  process.exit(1)
}

function required(key: string, message: string): string {
  return process.env[key] || refuse(`push-staging: ${key}: ${message}`)
}

function checkPush(staging: string, sha: string, source: string): void {
  // Git sends the actual push conversation's OIDs; receive-pack checks the old OID atomically.
  const input = readFileSync(0, 'utf8').replaceAll('\0', '')
  const end = input.indexOf('\n')
  // Match Bash read -r: split on space/tab; the last variable takes the remaining fields.
  const update = /^[ \t]*[^ \t]+[ \t]+([^ \t]+)[ \t]+([^ \t]+)[ \t]+(.+?)[ \t]*$/su.exec(
    input.slice(0, end),
  )
  if (
    end === -1 ||
    input.indexOf('\n', end + 1) !== -1 ||
    update?.[1] !== sha ||
    update[2] !== stagingRef ||
    update[3] !== staging ||
    !/[1-9a-f]/.test(staging)
  ) {
    refuse(
      'staging changed or was deleted after evaluation; nothing written. Re-run the latest Staging pin for the current promotion, if any.',
    )
  }

  // Inherit Git's -c authentication options via GIT_CONFIG_PARAMETERS.
  const advertised = spawnSync('git', ['ls-remote', '--exit-code', '--refs', 'origin', sourceRef], {
    encoding: 'utf8',
    stdio: ['inherit', 'pipe', 'inherit'],
  })
  if (advertised.status !== 0) refuse('Cannot verify the current deploy/main tip; nothing written.')

  // The pattern also matches suffixes: require exactly one exact ref.
  const tips = advertised.stdout.split('\n').flatMap((line) => {
    const match = /^\t*([^\t]+)\t+(.+?)\t*$/s.exec(line)
    return match?.[2] === sourceRef ? [match[1]] : []
  })
  if (tips.length !== 1) refuse('Cannot identify a unique deploy/main tip; nothing written.')
  if (tips[0] !== source) {
    refuse(
      'deploy/main changed after evaluation; nothing written. A gate promotion of the current tip runs its own pin.',
    )
  }
}

function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

const staging = required('STAGING', 'Expected staging tip is required')
const sha = required('SHA', 'Push commit is required')
const source = required('SOURCE', 'Promoted deploy/main commit is required')
const args = process.argv.slice(2)

if (args[0] === '--pre-push') {
  checkPush(staging, sha, source)
} else {
  const hooks = mkdtempSync(join(process.env.TMPDIR || '/tmp', 'push-staging.'))
  const cleanup = () => rmSync(hooks, { recursive: true, force: true })
  let child: ChildProcess | undefined
  const signals = [
    'SIGHUP',
    'SIGINT',
    'SIGTERM',
    'SIGPIPE',
    'SIGUSR1',
    'SIGUSR2',
    'SIGALRM',
    'SIGVTALRM',
  ] as const
  const interrupt = (signal: (typeof signals)[number]) => {
    child?.kill(signal)
    cleanup()
    process.exit(128 + constants.signals[signal])
  }
  for (const signal of signals) process.once(signal, interrupt)
  // Non-interactive Bash ignores QUIT itself; a group QUIT still ends git.
  const ignoreQuit = () => {}
  process.on('SIGQUIT', ignoreQuit)
  try {
    const config = join(import.meta.dirname, '../../config/kit/bunfig.gates.toml')
    writeFileSync(
      join(hooks, 'pre-push'),
      `#!/usr/bin/env bash\nunset BUN_OPTIONS "\${!BUN_CONFIG_@}"\nexec ${quote(process.execPath)} --no-env-file --config=${quote(config)} --no-install ${quote(import.meta.path)} --pre-push\n`,
      { mode: 0o755 },
    )
    try {
      child = spawn(
        'git',
        [...args, '-c', `core.hooksPath=${hooks}`, 'push', 'origin', `${sha}:${stagingRef}`],
        { stdio: 'inherit' },
      )
      await once(child, 'exit')
      process.exitCode = child.signalCode
        ? 128 + constants.signals[child.signalCode]
        : (child.exitCode ?? 1)
    } catch (error) {
      if (!(error instanceof Error)) throw error
      console.error(`push-staging: ${error.message}`)
      process.exitCode = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 127 : 126
    }
  } finally {
    for (const signal of signals) process.off(signal, interrupt)
    process.off('SIGQUIT', ignoreQuit)
    cleanup()
  }
}
