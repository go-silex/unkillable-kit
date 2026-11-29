// Primary secret gate: lefthook pre-commit + pre-push. CI uses the same range scan.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  copyFileSync,
  createReadStream,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { constants, machine, type } from 'node:os'
import { join } from 'node:path'
import { quoteGitPath } from './lib/git-path-quote.ts'

process.chdir(join(import.meta.dir, '../..'))
const root = process.cwd()
const pinFile = join(root, 'config/kit/trufflehog.version')
const workDir = join(root, 'scripts/kit')
const tempDirs: string[] = []
const tempRoot = process.env.TMPDIR || '/tmp'
const argvDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

class GateExit extends Error {
  constructor(readonly status: number) {
    super(`trufflehog gate exited ${status}`)
  }
}

function refuse(message: string, status = 1): never {
  console.error(message)
  throw new GateExit(status)
}

function tempDir(prefix: string, parent = tempRoot): string {
  const dir = mkdtempSync(join(parent, `${prefix}.`))
  tempDirs.push(dir)
  return dir
}

function isFile(path: string | Buffer): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false
}

type Output = 'inherit' | 'pipe' | 'ignore' | number

function run(
  command: string,
  args: string[],
  stdout: Output = 'inherit',
  stderr: Output = 'inherit',
) {
  const result = spawnSync(command, args, {
    stdio: ['inherit', stdout, stderr],
    // Capturing Git's pathname and commit lists must not impose a fixed output cap.
    maxBuffer: Infinity,
  })
  if (result.error) {
    const code = 'code' in result.error ? result.error.code : undefined
    const status = code === 'ENOENT' ? 127 : code === 'EACCES' ? 126 : 1
    refuse(result.error.message, status)
  }
  const signal = result.signal && constants.signals[result.signal]
  return { status: result.status ?? (signal ? 128 + signal : 1), stdout: result.stdout }
}

function checked(command: string, args: string[], stdout: Output = 'inherit') {
  const result = run(command, args, stdout)
  if (result.status !== 0) throw new GateExit(result.status)
  return result.stdout
}

function shellText(output: Buffer): string {
  return output.toString().replace(/\n+$/, '')
}

function gitText(...args: string[]): string {
  return shellText(checked('git', args, 'pipe'))
}

function assertActionPin(version: string): void {
  const workflow = join(root, '.github/workflows/secret-scan.yml')
  if (!isFile(workflow)) refuse(`ERROR: missing workflow ${workflow}`)
  const source = readFileSync(workflow, 'utf8')
  const lines = source.split('\n')
  // CI scans introduced commit patches here, not the action's base/head walk.
  const uses = lines.filter((line) =>
    /^[ \t\v\f\r]+uses:[ \t\v\f\r]*trufflesecurity\/trufflehog@/.test(line),
  ).length
  if (uses !== 0) {
    console.error(
      `ERROR: ${workflow} must not use trufflesecurity/trufflehog action (got ${uses}); use scripts/kit/trufflehog-check.ts --commits-only (Roxabi/roxabi-boilerplate-cf#284)`,
    )
    for (const [i, line] of lines.entries()) {
      if (line.includes('trufflesecurity/trufflehog@')) console.error(`${i + 1}:${line}`)
    }
    throw new GateExit(1)
  }
  if (!new RegExp(`v${version}`).test(source)) {
    refuse(
      `ERROR: ${workflow} must mention pinned v${version} (from config/kit/trufflehog.version)`,
    )
  }
}

async function sha256(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

const targets: Record<string, string | undefined> = {
  'Linux/x86_64': 'linux_amd64',
  'Linux/aarch64': 'linux_arm64',
  'Linux/arm64': 'linux_arm64',
  'Darwin/x86_64': 'darwin_amd64',
  'Darwin/arm64': 'darwin_arm64',
}

async function ensureBinary(version: string, pin: (key: string) => string): Promise<string> {
  const platform = `${type()}/${machine()}`
  const target = targets[platform] ?? refuse(`ERROR: no trufflehog pin for ${platform}`)
  let archivePin: string
  try {
    archivePin = pin(`sha256_${target}`)
  } catch (error) {
    console.error(`ERROR: no checksum pin for ${target}`)
    throw error
  }
  const binaryPin = pin(`sha256_bin_${target}`)
  const cache = join(root, '.cache/trufflehog', version, target)
  const binary = join(cache, 'trufflehog')
  if ((statSync(binary, { throwIfNoEntry: false })?.size ?? 0) > 0) {
    if ((await sha256(binary)) === binaryPin) return binary
    console.error('trufflehog: cached binary hash mismatch — re-fetching')
  }

  const archive = `trufflehog_${version}_${target}.tar.gz`
  const url = `https://github.com/trufflesecurity/trufflehog/releases/download/v${version}/${archive}`
  const download = tempDir('thog-pin')
  const archivePath = join(download, archive)
  console.log(`trufflehog: fetching pinned v${version} (${target})`)
  if (Bun.which('curl')) checked('curl', ['-fsSL', '--retry', '3', '-o', archivePath, url])
  else if (Bun.which('wget')) checked('wget', ['-q', '-O', archivePath, url])
  else refuse('ERROR: need curl or wget to fetch pinned trufflehog')
  const archiveHash = await sha256(archivePath)
  if (archiveHash !== archivePin) {
    refuse(
      `ERROR: trufflehog archive checksum mismatch (${target})\n  want ${archivePin}\n  got  ${archiveHash}`,
    )
  }

  checked('tar', ['-xzf', archivePath, '-C', download, 'trufflehog'])
  const extracted = join(download, 'trufflehog')
  const extractedHash = await sha256(extracted)
  if (extractedHash !== binaryPin) {
    refuse(
      `ERROR: extracted trufflehog hash mismatch (${target})\n  want ${binaryPin}\n  got  ${extractedHash}`,
    )
  }
  mkdirSync(cache, { recursive: true })
  chmodSync(extracted, statSync(extracted).mode | (0o111 & ~process.umask()))
  try {
    renameSync(extracted, binary)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
    const pending = join(tempDir('install', cache), 'trufflehog')
    copyFileSync(extracted, pending)
    renameSync(pending, binary)
  }
  return binary
}

function resolveHead(
  commitsOnly: boolean,
  base: string | undefined,
  rangeHead: string | undefined,
): string | undefined {
  if (commitsOnly || base !== undefined || rangeHead !== undefined) {
    return gitText('rev-parse', rangeHead || 'HEAD')
  }
  // Ordinary unborn HEAD: only `show-ref --exists` exit 2 proves a missing ref.
  const head = run('git', ['rev-parse', '--verify', '--quiet', 'HEAD'], 'pipe')
  if (head.status === 0) return shellText(head.stdout)
  const branch = head.status === 1 ? run('git', ['symbolic-ref', '-q', 'HEAD'], 'pipe') : undefined
  if (branch?.status === 0) {
    let branchRef: string
    try {
      branchRef = argvDecoder.decode(branch.stdout).replace(/\n+$/, '')
    } catch {
      refuse('trufflehog: refusing unresolved HEAD: symbolic ref is not valid UTF-8', 128)
    }
    const diagnostics = join(tempDir('thog-ref'), 'show-ref.log')
    const fd = openSync(diagnostics, 'w')
    let status: number
    try {
      // Preserve the diagnostic ordering of the shell's `2>&1`.
      status = run('git', ['show-ref', '--exists', branchRef], fd, fd).status
    } finally {
      closeSync(fd)
    }
    if (status === 2) return undefined
    if (status === 0)
      refuse(`trufflehog: refusing unresolved HEAD (${branchRef}): branch ref exists`, 128)
    console.error(
      `trufflehog: refusing unresolved HEAD (${branchRef}): git show-ref --exists exited ${status}; not treating it as unborn`,
    )
    const diagnostic = shellText(readFileSync(diagnostics))
    if (diagnostic) console.error(diagnostic)
    throw new GateExit(status)
  }
  run('git', ['rev-parse', '--verify', 'HEAD'], 'ignore')
  throw new GateExit(head.status)
}

function detectBaseRef(): string | undefined {
  for (const candidate of [
    'origin/staging',
    'origin/main',
    'origin/master',
    'staging',
    'main',
    'master',
  ]) {
    const ref = run('git', ['rev-parse', '--verify', '--quiet', candidate], 'ignore')
    if (ref.status === 0) return candidate
    if (ref.status !== 1) throw new GateExit(ref.status)
  }
  return undefined
}

function stagedFiles(): string[] {
  const paths = checked('git', ['diff', '--cached', '--name-only', '--diff-filter=d', '-z'], 'pipe')
  const files: string[] = []
  // Filtering stat() with the raw pathname avoids mistaking an invalid UTF-8 path for an absent file.
  for (let from = 0; from < paths.length; ) {
    const to = paths.indexOf(0, from)
    const path = paths.subarray(from, to === -1 ? paths.length : to)
    from = to === -1 ? paths.length : to + 1
    if (path.length === 0 || !isFile(path)) continue
    try {
      files.push(argvDecoder.decode(path))
    } catch {
      refuse(
        `trufflehog: cannot scan staged filename ${quoteGitPath(path)}: not valid UTF-8; rename it before committing`,
      )
    }
  }
  return files
}

function scanHistory(commitsOnly: boolean, scanFiles: (files: string[]) => void): void {
  const { THOG_RANGE_BASE: base, THOG_RANGE_HEAD: rangeHead } = process.env
  const head = resolveHead(commitsOnly, base, rangeHead)
  if (head === undefined) return
  const tip = rangeHead || 'HEAD'

  // Scan a set difference rather than TruffleHog's date-ordered stop marker.
  function scanPatches(label: string, since?: string): void {
    if (!(Number(gitText('rev-list', '--count', since ? `${since}..${head}` : head!)) > 0)) return
    const commits = gitText('rev-list', '--reverse', since ? `${since}..${tip}` : tip)
      .split('\n')
      .filter(Boolean)
    if (!commits.length) return
    console.log(`trufflehog: scanning ${commits.length} introduced commit(s) ${label}`)
    const patches = tempDir('thog-patches')
    const files = commits.map((sha) => {
      const path = join(patches, `${sha}.patch`)
      const fd = openSync(path, 'w')
      try {
        // Combined diff includes merge resolutions.
        checked('git', ['show', '--cc', '--format=medium', sha], fd)
      } finally {
        closeSync(fd)
      }
      return path
    })
    scanFiles(files)
  }

  if (base === '') {
    scanPatches('(THOG_RANGE empty base → full)')
    return
  }
  const ref = base === undefined ? detectBaseRef() : 'THOG_RANGE_BASE'
  if (ref === undefined) {
    scanPatches('(no origin base — full local history)')
    return
  }
  const baseSha = base ?? gitText('rev-parse', ref)
  if (baseSha === head) return

  const merge = run('git', ['merge-base', head, baseSha], 'pipe')
  if (merge.status === 1) {
    scanPatches(`after ${ref} (full history, no merge-base)`)
  } else if (merge.status !== 0) {
    throw new GateExit(merge.status)
  } else {
    const since = shellText(merge.stdout)
    scanPatches(`after ${ref} (${since.slice(0, 7)}..${head.slice(0, 7)})`, since)
  }
}

function writeExcludes(): string {
  const excludeSource = join(workDir, 'trufflehog-exclude-paths.txt')
  const excludes = join(tempDir('thog-exclude'), 'paths')
  if (!isFile(excludeSource)) {
    writeFileSync(excludes, 'node_modules\n\\.venv\n')
    console.error(`WARN: ${excludeSource} missing — minimal excludes only`)
    return excludes
  }
  const lines = readFileSync(excludeSource, 'utf8')
    .split('\n')
    .filter((line) => !/^[ \t\v\f\r]*(#|$)/.test(line))
  writeFileSync(excludes, lines.length ? `${lines.join('\n')}\n` : '')
  return excludes
}

async function main(args: string[]): Promise<void> {
  const commitsOnly = args[0] === '--commits-only'
  if (!isFile(pinFile)) refuse(`ERROR: missing pin ${pinFile}`)
  const pins = new Map<string, string>()
  for (const line of readFileSync(pinFile, 'utf8').split('\n')) {
    const equals = line.indexOf('=')
    if (equals !== -1) pins.set(line.slice(0, equals), line.slice(equals + 1))
  }
  const pin = (key: string) => pins.get(key) ?? refuse(`ERROR: pin ${pinFile} missing ${key}`)
  const version = pin('version')
  const action = pin('action_sha')
  if (args[commitsOnly ? 1 : 0] === '--assert-pin') {
    assertActionPin(version)
    console.log(`trufflehog pin ok: v${version} @ ${action}`)
    return
  }

  const excludes = writeExcludes()
  const detectors = join(workDir, 'trufflehog-detectors.yaml')
  // Kit keys cannot be verified with a third party; they need their own unverified pass.
  const custom = isFile(detectors)
  if (!custom) console.error(`WARN: ${detectors} missing — kit-issued sk_ keys are NOT scanned`)
  assertActionPin(version)
  const binary = await ensureBinary(version, pin)
  let scanned = false
  let failed = false
  function scanFiles(files: string[]): void {
    scanned = true
    for (const pass of custom
      ? ['--only-verified', `--config=${detectors}`]
      : ['--only-verified']) {
      // Without --no-update TruffleHog replaces its own pinned executable.
      try {
        checked(binary, [
          '--no-update',
          'filesystem',
          pass,
          '--fail',
          `--exclude-paths=${excludes}`,
          '--',
          ...files,
        ])
      } catch (error) {
        if (!(error instanceof GateExit)) throw error
        failed = true
      }
    }
  }

  scanHistory(commitsOnly, scanFiles)

  if (!commitsOnly) {
    const files = stagedFiles()
    if (files.length > 0) {
      console.log(`trufflehog: scanning ${files.length} staged file(s)`)
      scanFiles(files)
    }
  }
  if (!scanned) console.log('trufflehog: nothing in range (on base, no staged files) — ok')
  if (failed) refuse('trufflehog: secret(s) found — fix before commit/push (CI is too late)', 183)
}

try {
  await main(process.argv.slice(2))
} catch (error) {
  if (error instanceof GateExit) process.exitCode = error.status
  else {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
} finally {
  for (const dir of tempDirs.reverse()) rmSync(dir, { recursive: true, force: true })
}
