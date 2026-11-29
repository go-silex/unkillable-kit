import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  createReadStream,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs'
import { constants, machine, type } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'

// Use the repository pin and config, never an actionlint on PATH or a Product config.
const root = join(import.meta.dirname, '../..')
const pin = join(root, 'config/kit/actionlint.version')
const config = join(root, 'config/kit/actionlint.yaml')

class CommandExit extends Error {
  constructor(
    readonly status: number,
    message = '',
  ) {
    super(message)
  }
}

function refuse(message: string): never {
  throw new CommandExit(1, message)
}

function file(path: string) {
  const info = statSync(path, { throwIfNoEntry: false })
  return info?.isFile() ? info : undefined
}

function pinValue(lines: readonly string[], key: string, missingNote = ''): string {
  const prefix = `${key}=`
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index]
    if (line?.startsWith(prefix)) return line.slice(prefix.length)
  }
  return refuse(`ERROR: pin ${pin} missing ${key}${missingNote}`)
}

function target(): string {
  const os = type()
  const arch = machine()
  if (os === 'Linux' && arch === 'x86_64') return 'linux_amd64'
  if (os === 'Linux' && (arch === 'aarch64' || arch === 'arm64')) return 'linux_arm64'
  if (os === 'Darwin' && arch === 'x86_64') return 'darwin_amd64'
  if (os === 'Darwin' && arch === 'arm64') return 'darwin_arm64'
  refuse(`ERROR: no actionlint pin for ${os}/${arch}`)
}

async function sha256(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

function run(command: string, args: string[], capture = false): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>()
  const child = spawn(command, args, {
    stdio: ['inherit', capture ? 'pipe' : 'inherit', 'inherit'],
  })
  let stdout = ''
  child.stdout?.setEncoding('utf8').on('data', (chunk) => {
    stdout += chunk
  })
  child.once('error', (error: NodeJS.ErrnoException) => {
    reject(
      new CommandExit(error.code === 'ENOENT' ? 127 : 126, `actionlint-check: ${error.message}`),
    )
  })
  child.once('close', (status, signal) => {
    if (status === 0) resolve(stdout.replace(/\n+$/, ''))
    else reject(new CommandExit(signal ? 128 + constants.signals[signal] : (status ?? 1)))
  })
  return promise
}

async function installBinary(from: string, dir: string, bin: string): Promise<void> {
  // Stage beside the cache entry so readers never see a copy in progress, even if TMPDIR
  // is on another filesystem. On a signal, let the child finish before removing its copy.
  const staged = join(dir, `.actionlint.${randomUUID()}`)
  let ownsStage = false
  let interrupted = 0
  const handlers = (['SIGHUP', 'SIGINT', 'SIGTERM', 'SIGQUIT', 'SIGPIPE'] as const).map(
    (signal) =>
      [
        signal,
        () => {
          // Non-interactive Bash ignores QUIT; a failed foreground copy still takes its error path.
          if (signal !== 'SIGQUIT') interrupted ||= 128 + constants.signals[signal]
        },
      ] as const,
  )
  for (const [signal, handler] of handlers) process.on(signal, handler)
  function checkSignal() {
    if (interrupted) throw new CommandExit(interrupted)
  }
  try {
    // Record ownership without yielding; a killed creator cannot orphan an unreported path.
    const fd = openSync(staged, 'wx', 0o600)
    ownsStage = true
    closeSync(fd)
    checkSignal()
    try {
      await run('cp', [from, staged])
      checkSignal()
      await run('chmod', ['755', staged])
      checkSignal()
      await run('mv', ['-f', staged, bin])
      checkSignal()
    } catch {
      // A group signal can make the child close callback run before Bun dispatches the
      // same signal to this process. Let the signal callback run before classifying failure.
      await setImmediate()
      checkSignal()
      refuse(`ERROR: cannot install actionlint at ${bin}`)
    }
  } finally {
    if (ownsStage) rmSync(staged, { force: true })
    for (const [signal, handler] of handlers) process.off(signal, handler)
  }
}

async function ensureBinary(lines: readonly string[], version: string): Promise<string> {
  const platform = target()
  const want = pinValue(lines, `sha256_${platform}`, `\nERROR: no checksum pin for ${platform}`)
  const binWant = pinValue(lines, `sha256_bin_${platform}`)
  const dir = join(root, '.cache/actionlint', version, platform)
  const bin = join(dir, 'actionlint')
  if (file(bin)?.size) {
    if ((await sha256(bin)) === binWant) return bin
    console.error('actionlint: cached binary hash mismatch — re-fetching')
  }

  const archive = `actionlint_${version}_${platform}.tar.gz`
  const url = `https://github.com/rhysd/actionlint/releases/download/v${version}/${archive}`
  const tmp = mkdtempSync(join(process.env.TMPDIR || '/tmp', 'actionlint-pin.'))
  try {
    console.error(`actionlint: fetching pinned v${version} (${platform})`)
    const path = join(tmp, archive)
    if (Bun.which('curl')) await run('curl', ['-fsSL', '--retry', '3', '-o', path, url])
    else if (Bun.which('wget')) await run('wget', ['-q', '-O', path, url])
    else refuse('ERROR: need curl or wget to fetch pinned actionlint')
    const got = await sha256(path)
    if (got !== want) {
      refuse(
        `ERROR: actionlint archive checksum mismatch (${platform})\n  want ${want}\n  got  ${got}`,
      )
    }
    await run('tar', ['-xzf', path, '-C', tmp, 'actionlint'])
    const extracted = join(tmp, 'actionlint')
    const actualBin = await sha256(extracted)
    if (actualBin !== binWant) {
      refuse(
        `ERROR: extracted actionlint hash mismatch (${platform})\n  want ${binWant}\n  got  ${actualBin}`,
      )
    }
    mkdirSync(dir, { recursive: true })
    await installBinary(extracted, dir, bin)
    return bin
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

try {
  if (!file(config)) refuse(`ERROR: missing kit actionlint config ${config}`)
  if (!file(pin)) refuse(`ERROR: missing pin ${pin}`)
  const lines = readFileSync(pin, 'utf8').split('\n')
  const version = pinValue(lines, 'version')
  const args = process.argv.slice(2)
  if (args.length === 0)
    refuse('ERROR: actionlint-check.sh needs workflow files; it does not scan the tree')

  const bin = await ensureBinary(lines, version)
  const [actualVersion] = (await run(bin, ['-version'], true)).split('\n', 1)
  if (actualVersion !== version)
    refuse(`ERROR: actionlint -version is '${actualVersion}', pin is ${version}`)
  // A supplied -config-file replaces .github/actionlint.yaml; disable the optional integrations.
  await run(bin, [
    '-config-file',
    config,
    '-shellcheck=',
    '-pyflakes=',
    '-no-color',
    '-oneline',
    ...args,
  ])
} catch (error) {
  if (error instanceof CommandExit) {
    if (error.message) console.error(error.message)
    process.exitCode = error.status
  } else {
    console.error(String(error))
    process.exitCode = 1
  }
}
