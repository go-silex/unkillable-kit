/** Checkout overlay inventory: Git provenance and the current filesystem are separate views. */
import { spawnSync } from 'node:child_process'
import { lstatSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { checkoutGuard, inspectSubmodules, workingPaths } from './checkout-integrity.ts'

export function stagedDiff(stdin: 'ignore' | 'inherit') {
  return spawnSync('git', ['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z'], {
    stdio: [stdin, 'pipe', 'inherit'],
    maxBuffer: Infinity,
  })
}

// Yield the final unterminated record too; callers decide whether it is valid.
export function* rawRecords(output: Buffer): Generator<Buffer> {
  for (let start = 0; start < output.length; ) {
    const end = output.indexOf(0, start)
    yield output.subarray(start, end < 0 ? output.length : end)
    if (end < 0) return
    start = end + 1
  }
}

export type CheckoutLsFilesOptions = {
  /** Include non-ignored untracked paths; the object selects a per-directory ignore file. */
  untracked?: boolean | { excludePerDirectory: string }
  /** Optional pathspecs after `--`. */
  pathspecs?: readonly string[]
  /** Git binary for the HEAD probe: the one that runs the listing, with the same `env`. */
  git?: string
  /** Exclude paths before probing the filesystem. */
  include?: (path: string) => boolean
}

function headTreeExists(root: string, git: string, env: NodeJS.ProcessEnv): boolean {
  return (
    spawnSync(git, ['rev-parse', '--verify', '--quiet', 'HEAD^{tree}'], { cwd: root, env })
      .status === 0
  )
}

function listingArgs(options: CheckoutLsFilesOptions, head: boolean): string[] {
  const args = ['ls-files', '-z', '--cached']
  if (options.untracked === true) args.push('--others', '--exclude-standard')
  else if (options.untracked)
    args.push('--others', `--exclude-per-directory=${options.untracked.excludePerDirectory}`)
  if (head) args.push('--with-tree=HEAD')
  if (options.pathspecs?.length) args.push('--', ...options.pathspecs)
  return args
}

export type CheckoutEntry = {
  path: string
  headMode?: string
  indexModes: string[]
  listedWithoutHead: boolean
  type: 'file' | 'directory' | 'symlink' | 'other' | 'missing'
}
export class CheckoutGitError extends Error {}

export function gitOutput(
  root: string,
  git: string,
  env: NodeJS.ProcessEnv,
  args: string[],
  rejectStderr = false,
): Buffer {
  const result = spawnSync(
    git,
    ['-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', ...args],
    { cwd: root, env, maxBuffer: 64 * 1024 * 1024 },
  )
  if (result.error || result.status !== 0 || (rejectStderr && result.stderr.length > 0))
    throw new CheckoutGitError(
      `git ${args.join(' ')} failed in ${root}: ${result.error?.message ?? result.stderr.toString().trim()}`,
    )
  return result.stdout
}

function records(output: Buffer, strict: boolean): string[] {
  const paths: string[] = []
  let offset = 0
  for (const bytes of rawRecords(output)) {
    offset += bytes.length
    if (offset >= output.length) throw new Error('unterminated path in Git inventory')
    offset++
    if (strict) {
      try {
        paths.push(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes))
      } catch {
        throw new Error('non-UTF-8 path in Git inventory')
      }
    } else paths.push(bytes.toString())
  }
  return paths
}

function diskType(root: string, path: string): CheckoutEntry['type'] {
  try {
    const info = lstatSync(resolve(root, path))
    if (info.isFile()) return 'file'
    if (info.isDirectory()) return 'directory'
    if (info.isSymbolicLink()) return 'symlink'
    return 'other'
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
    return 'missing'
  }
}

/** Historical replacements must not be mistaken for live overlay entries. */
export function isOverlayLive(entry: CheckoutEntry): boolean {
  if (entry.type === 'missing') return false
  if (entry.type === 'directory' && entry.headMode && entry.headMode !== '160000')
    return entry.indexModes.includes('160000')
  if (entry.type === 'symlink' && entry.headMode && entry.headMode !== '120000')
    return entry.listedWithoutHead
  return true
}

/** Follow live links to files for content scanners. */
export function isLiveRegularFile(root: string, entry: CheckoutEntry): boolean {
  if (!isOverlayLive(entry)) return false
  if (entry.type === 'file') return true
  if (entry.type !== 'symlink') return false
  try {
    return statSync(resolve(root, entry.path)).isFile()
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return false
    throw error
  }
}

/** Enumerate the same scoped union used by the scanners without probing the filesystem. */
export function checkoutListedPaths(
  root: string,
  options: CheckoutLsFilesOptions = {},
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const git = options.git ?? 'git'
  const args = listingArgs(options, headTreeExists(root, git, env))
  return records(gitOutput(root, git, env, args), false)
}
/** Enumerate the index and non-ignored untracked paths without HEAD or disk probing. */
export function checkoutWorkingPaths(root: string, env: NodeJS.ProcessEnv = process.env) {
  const git = 'git'
  return workingPaths(
    root,
    git,
    env,
    (dir, e) => records(gitOutput(dir, git, e, listingArgs({ untracked: true }, false)), false),
    (dir, e, guard) => inspectModes(dir, git, e, guard, false),
  )
}

function retainMode(
  record: string,
  selected: Set<string>,
  modes: Map<string, string[]>,
  tagged: boolean,
): void {
  const tab = record.indexOf('\t')
  if (tab === -1) return
  const path = record.slice(tab + 1)
  if (!selected.has(path)) return
  const found = modes.get(path) ?? []
  found.push(record.slice(tagged ? 2 : 0, tagged ? 8 : 6))
  modes.set(path, found)
}

function guardRecord(guard: (record: Buffer) => void, record: Buffer): unknown {
  try {
    guard(record)
  } catch (error) {
    return error
  }
}

async function readModes(
  stream: ReadableStream<Uint8Array>,
  selected: Set<string>,
  tagged: boolean,
  guard?: (record: Buffer) => void,
) {
  const modes = new Map<string, string[]>()
  let problem: unknown
  let pending: Buffer | undefined
  for await (const chunk of stream) {
    const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
    let start = 0
    for (let end = bytes.indexOf(0); end !== -1; end = bytes.indexOf(0, start)) {
      const part = bytes.subarray(start, end)
      const record = pending ? Buffer.concat([pending, part]) : part
      if (guard && !problem) problem = guardRecord(guard, record)
      retainMode(record.toString(), selected, modes, tagged)
      pending = undefined
      start = end + 1
    }
    if (start < bytes.length)
      pending = pending ? Buffer.concat([pending, bytes.subarray(start)]) : bytes.subarray(start)
  }
  return { modes, unterminated: Boolean(pending?.length), problem }
}

/** Stream unscoped metadata and retain only paths selected by the original listing. */
async function streamModes(
  root: string,
  git: string,
  env: NodeJS.ProcessEnv,
  args: string[],
  selected: Set<string>,
  strict: boolean,
  guard?: (record: Buffer) => void,
): Promise<Map<string, string[]>> {
  const stdio = { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' } as const
  let proc: ReturnType<typeof Bun.spawn<'ignore', 'pipe', 'pipe'>>
  try {
    proc = Bun.spawn(
      [git, '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', ...args],
      { cwd: root, env, ...stdio },
    )
  } catch (error) {
    throw new CheckoutGitError(`git ${args.join(' ')} failed in ${root}: ${error}`)
  }
  const stderr = new Response(proc.stderr).text()
  const [{ modes, unterminated, problem }, status, error] = await Promise.all([
    readModes(proc.stdout, selected, args.includes('--stage'), guard),
    proc.exited,
    stderr,
  ])
  if (status !== 0 || (strict && error.length > 0))
    throw new CheckoutGitError(`git ${args.join(' ')} failed in ${root}: ${error.trim()}`)
  if (unterminated) throw new Error('unterminated path in Git inventory')
  if (problem) throw problem
  return modes
}
async function inspectModes(
  root: string,
  git: string,
  env: NodeJS.ProcessEnv,
  guard: ReturnType<typeof checkoutGuard>,
  strict: boolean,
) {
  const selected = new Set<string>()
  const read = (args: string[], inspect: (record: Buffer) => void) =>
    streamModes(root, git, env, args, selected, strict, inspect)
  if (headTreeExists(root, git, env))
    await read(['-C', root, 'ls-tree', '-r', '-z', 'HEAD'], guard.inspectHead)
  await read(['-C', root, 'ls-files', '-v', '--stage', '-z'], guard.inspect)
}

/** Enumerate the scoped HEAD/index/untracked union and classify its live objects. */
export async function checkoutInventory(
  root: string,
  options: CheckoutLsFilesOptions = {},
  env: NodeJS.ProcessEnv = process.env,
  strict = false,
): Promise<CheckoutEntry[]> {
  const git = options.git ?? 'git'
  const headExists = headTreeExists(root, git, env)
  const list = (args: string[], strictPaths = strict) =>
    records(gitOutput(root, git, env, args, strict), strictPaths)
  const paths = list(listingArgs(options, headExists)).filter(options.include ?? (() => true))
  const selected = new Set(paths)
  const withoutHead = headExists ? new Set(list(listingArgs(options, false))) : selected
  const guard = checkoutGuard(root, git, env)
  const head = headExists
    ? await streamModes(
        root,
        git,
        env,
        ['ls-tree', '-r', '-z', 'HEAD'],
        selected,
        strict,
        guard.inspectHead,
      )
    : new Map<string, string[]>()
  const index = await streamModes(
    root,
    git,
    env,
    ['ls-files', '-v', '--stage', '-z'],
    selected,
    strict,
    guard.inspect,
  )
  await inspectSubmodules(root, guard.submodules, git, env, (dir, childEnv, childGuard) =>
    inspectModes(dir, git, childEnv, childGuard, strict),
  )
  return [...new Set(paths)].filter(Boolean).map((path) => ({
    path,
    headMode: head.get(path)?.at(-1),
    indexModes: index.get(path) ?? [],
    listedWithoutHead: withoutHead.has(path),
    type: diskType(root, path),
  }))
}
