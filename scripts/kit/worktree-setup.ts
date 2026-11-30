import { isUtf8 } from 'node:buffer'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { constants, tmpdir } from 'node:os'
import { join } from 'node:path'

class CommandFailure extends Error {
  constructor(readonly status: number) {
    super(`command exited with status ${status}`)
  }
}

function signalExitStatus(signal: NodeJS.Signals) {
  return 128 + constants.signals[signal]
}

function spawnFailure(error: NodeJS.ErrnoException, report = true): never {
  if (report) console.error(`worktree-setup: ${error.message}`)
  throw new CommandFailure(error.code === 'ENOENT' ? 127 : 126)
}

function run(
  command: string,
  args: string[],
  mode: 'inherit' | 'capture' | 'unchecked' = 'inherit',
): string {
  const result = spawnSync(command, args, {
    stdio:
      mode === 'inherit'
        ? 'inherit'
        : ['inherit', mode === 'capture' ? 'pipe' : 'inherit', 'ignore'],
    encoding: 'utf8',
  })
  if (mode === 'unchecked') return ''
  if (result.error) spawnFailure(result.error, mode === 'inherit')
  const status = result.status ?? (result.signal ? signalExitStatus(result.signal) : 1)
  if (status !== 0) throw new CommandFailure(status)
  // Bash command substitution strips trailing newlines, not other whitespace.
  return (result.stdout ?? '').replace(/\n+$/, '')
}

function copyRawPaths(example: Buffer, destination: Buffer) {
  // xargs hands raw NUL-delimited argv to cp without lossy JS string decoding.
  const nul = Buffer.alloc(1)
  const result = spawnSync('xargs', ['-0', '-n', '2', 'cp'], {
    input: Buffer.concat([example, nul, destination, nul]),
    stdio: ['pipe', 'inherit', 'inherit'],
  })
  if (result.error) spawnFailure(result.error)
  const status = result.status ?? (result.signal ? signalExitStatus(result.signal) : 1)
  // GNU xargs maps a child exit of 1 to 123; cp returns 1 on an ordinary copy failure.
  if (status !== 0) throw new CommandFailure(status === 123 ? 1 : status)
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

function hasEntry(path: Buffer): boolean {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

function sortApps(apps: Buffer[]): Buffer[] {
  if (apps.length < 2) return apps
  const locale = process.env.LC_ALL || process.env.LC_COLLATE || process.env.LANG || 'C'
  if (/^(?:C(?:\.UTF-?8)?|POSIX)$/i.test(locale)) return apps.sort(Buffer.compare)
  // Bash's glob uses the active locale's collation, even for raw POSIX path bytes.
  const input = Buffer.alloc(apps.reduce((size, app) => size + app.length + 1, 0))
  let offset = 0
  for (const app of apps) {
    offset += app.copy(input, offset) + 1
  }
  const sorted = spawnSync('sort', ['-z', '-s'], { input, maxBuffer: Infinity })
  if (sorted.error) throw sorted.error
  if (sorted.status !== 0) {
    process.stderr.write(sorted.stderr)
    throw new CommandFailure(sorted.status ?? 1)
  }
  let start = 0
  for (let index = 0; index < apps.length; index += 1) {
    const end = sorted.stdout.indexOf(0, start)
    apps[index] = sorted.stdout.subarray(start, end)
    start = end + 1
  }
  return apps
}

function seedLocalFiles() {
  // Retain cp's mode and symlink handling for local secrets, and its diagnostics.
  if (isFile('.env.example') && !isFile('.env')) {
    run('cp', ['.env.example', '.env'])
    console.log('worktree-setup: created .env from .env.example')
  }

  let apps: Buffer[]
  try {
    apps = readdirSync('apps', { encoding: 'buffer' })
  } catch {
    // No matches: Bash's nullglob also yields nothing for a missing/unreadable apps dir.
    return
  }
  for (const app of sortApps(apps)) {
    if (app[0] === 46) continue // A leading dot is not matched by Bash's glob.
    const destination = Buffer.concat([Buffer.from('apps/'), app, Buffer.from('/.dev.vars')])
    const example = Buffer.concat([destination, Buffer.from('.example')])
    if (!hasEntry(example) || hasEntry(destination)) continue
    if (isUtf8(app)) {
      run('cp', [example.toString(), destination.toString()])
    } else {
      copyRawPaths(example, destination)
    }
    process.stdout.write(
      Buffer.concat([
        Buffer.from('worktree-setup: created '),
        destination,
        Buffer.from(' from .dev.vars.example\n'),
      ]),
    )
  }
}

async function warmInstall() {
  const temp = mkdtempSync(join(tmpdir(), 'worktree-setup-'))
  const snapshot = join(temp, 'bun.lock')
  const cleanup = () => rmSync(temp, { recursive: true, force: true })
  const signals = ['SIGHUP', 'SIGINT', 'SIGTERM', 'SIGPIPE'] as const
  const ignoreQuit = () => {}
  const onSignal = (signal: NodeJS.Signals) => {
    cleanup()
    process.exit(signalExitStatus(signal))
  }
  // Keep Bash's EXIT-trap cleanup when the installer and this process receive a group signal.
  for (const signal of signals) process.on(signal, onSignal)
  // Bash ignores parent-only QUIT, but the install subprocess can still exit on a group QUIT.
  process.on('SIGQUIT', ignoreQuit)
  try {
    run('cp', ['bun.lock', snapshot])
    // Let Bun discover the worktree's bunfig.toml as usual; the gate config is only for this entrypoint.
    const install = spawn('bun', ['install', '--minimum-release-age', '0'], { stdio: 'inherit' })
    const [code, signal] = await once(install, 'exit').catch((error) => spawnFailure(error))
    const status = code ?? (signal ? signalExitStatus(signal) : 1)
    if (status !== 0) throw new CommandFailure(status)
    let unchanged = false
    try {
      unchanged = readFileSync('bun.lock').equals(readFileSync(snapshot))
    } catch {
      // Like cmp -s, an unreadable or removed lockfile fails the same check.
    }
    if (!unchanged) {
      console.error(
        'worktree-setup: bun install changed bun.lock; review and commit the lockfile normalization',
      )
      throw new CommandFailure(1)
    }
  } finally {
    for (const signal of signals) process.off(signal, onSignal)
    process.off('SIGQUIT', ignoreQuit)
    cleanup()
  }
}

try {
  seedLocalFiles()
  await warmInstall()
  // In linked worktrees Lefthook's relative path is wrong: Git uses the common directory.
  const GIT_DIR = run('git', ['rev-parse', '--git-dir'], 'capture')
  // Bash assignments keep these variables exported only if they already were.
  if (process.env.GIT_DIR !== undefined) process.env.GIT_DIR = GIT_DIR
  const GIT_COMMON_DIR = run('git', ['rev-parse', '--git-common-dir'], 'capture')
  if (process.env.GIT_COMMON_DIR !== undefined) process.env.GIT_COMMON_DIR = GIT_COMMON_DIR
  if (GIT_DIR !== GIT_COMMON_DIR)
    run('git', ['config', '--unset-all', 'core.hooksPath'], 'unchecked')
} catch (error) {
  if (error instanceof CommandFailure) {
    process.exitCode = error.status
  } else {
    console.error(`worktree-setup: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
