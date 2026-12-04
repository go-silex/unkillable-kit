import { type ChildProcess, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  createReadStream,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs'
import { constants, machine, type } from 'node:os'
import { join } from 'node:path'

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

function commandResult(child: ChildProcess): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>()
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

let activePid: number | undefined
let cancelled = false
for (const signal of ['SIGHUP', 'SIGINT', 'SIGTERM', 'SIGQUIT', 'SIGPIPE'] as const) {
  process.on(signal, () => {
    // The Bash supervisor decides the public status. Here, only stop and drain the work.
    if (signal !== 'SIGQUIT') cancelled = true
    if (activePid === undefined) return
    try {
      process.kill(-activePid, signal)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    }
  })
}

function checkCancelled() {
  if (cancelled) throw new CommandExit(1)
}

async function run(command: string, args: string[], capture = false): Promise<string> {
  checkCancelled()
  const child = spawn(command, args, {
    detached: true,
    stdio: ['inherit', capture ? 'pipe' : 'inherit', 'inherit'],
  })
  activePid = child.pid
  try {
    return await commandResult(child)
  } finally {
    activePid = undefined
    checkCancelled()
  }
}

async function installBinary(
  tmp: string,
  version: string,
  platform: string,
  want: string,
  binWant: string,
  dir: string,
  bin: string,
): Promise<void> {
  let staged: string | undefined
  try {
    const archive = `actionlint_${version}_${platform}.tar.gz`
    const url = `https://github.com/rhysd/actionlint/releases/download/v${version}/${archive}`
    console.error(`actionlint: fetching pinned v${version} (${platform})`)
    const path = join(tmp, archive)
    if (Bun.which('curl')) await run('curl', ['-fsSL', '--retry', '3', '-o', path, url])
    else if (Bun.which('wget')) await run('wget', ['-q', '-O', path, url])
    else refuse('ERROR: need curl or wget to fetch pinned actionlint')
    const got = await sha256(path)
    checkCancelled()
    if (got !== want) {
      refuse(
        `ERROR: actionlint archive checksum mismatch (${platform})\n  want ${want}\n  got  ${got}`,
      )
    }
    await run('tar', ['-xzf', path, '-C', tmp, 'actionlint'])
    const extracted = join(tmp, 'actionlint')
    const actualBin = await sha256(extracted)
    checkCancelled()
    if (actualBin !== binWant) {
      refuse(
        `ERROR: extracted actionlint hash mismatch (${platform})\n  want ${binWant}\n  got  ${actualBin}`,
      )
    }
    mkdirSync(dir, { recursive: true })
    // Own the stage before yielding. Renaming within the cache filesystem is atomic.
    const stage = join(dir, `.actionlint.${randomUUID()}`)
    const fd = openSync(stage, 'wx', 0o600)
    staged = stage
    closeSync(fd)
    try {
      await run('cp', [extracted, stage])
      chmodSync(stage, 0o755)
      renameSync(stage, bin)
    } catch {
      checkCancelled()
      refuse(`ERROR: cannot install actionlint at ${bin}`)
    }
  } finally {
    if (staged) rmSync(staged, { force: true })
  }
}

async function ensureBinary(
  tmp: string,
  lines: readonly string[],
  version: string,
): Promise<string> {
  const platform = target()
  const want = pinValue(lines, `sha256_${platform}`, `\nERROR: no checksum pin for ${platform}`)
  const binWant = pinValue(lines, `sha256_bin_${platform}`)
  const dir = join(root, '.cache/actionlint', version, platform)
  const bin = join(dir, 'actionlint')
  if (file(bin)?.size) {
    if ((await sha256(bin)) === binWant) return bin
    console.error('actionlint: cached binary hash mismatch — re-fetching')
  }

  await installBinary(tmp, version, platform, want, binWant, dir, bin)
  return bin
}

try {
  if (!file(config)) refuse(`ERROR: missing kit actionlint config ${config}`)
  if (!file(pin)) refuse(`ERROR: missing pin ${pin}`)
  const lines = readFileSync(pin, 'utf8').split('\n')
  const version = pinValue(lines, 'version')
  const [, , tmp, ...args] = process.argv
  if (!tmp || args.length === 0)
    refuse('ERROR: actionlint-check.sh needs workflow files; it does not scan the tree')

  const bin = await ensureBinary(tmp, lines, version)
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
