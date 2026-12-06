/** Checkout overlay inventory: Git provenance and the current filesystem are separate views. */
import { spawnSync } from 'node:child_process'
import { lstatSync, type Stats, statSync } from 'node:fs'
import { resolve } from 'node:path'

export type CheckoutLsFilesOptions = {
  /**
   * When true, include `--others --exclude-standard`.
   * Pass `{ excludePerDirectory: '.gitignore' }` for banlist's narrower ignore rules.
   */
  untracked?: boolean | { excludePerDirectory: string }
  /** Optional pathspecs after `--`. */
  pathspecs?: readonly string[]
  /** Git binary for the HEAD probe: the one that runs the listing, with the same `env`. */
  git?: string
}

function headTreeExists(root: string, git: string, env: NodeJS.ProcessEnv): boolean {
  const result = spawnSync(git, ['rev-parse', '--verify', '--quiet', 'HEAD^{tree}'], {
    cwd: root,
    env,
    encoding: 'utf8',
  })
  return result.status === 0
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
    throw new Error(
      `git ${args.join(' ')} failed in ${root}: ${result.error?.message ?? result.stderr.toString().trim()}`,
    )
  return result.stdout
}

function records(output: Buffer, strict: boolean): string[] {
  const paths: string[] = []
  for (let start = 0; start < output.length; ) {
    const end = output.indexOf(0, start)
    if (end === -1) throw new Error('unterminated path in Git inventory')
    const bytes = output.subarray(start, end)
    if (strict) {
      try {
        paths.push(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes))
      } catch {
        throw new Error('non-UTF-8 path in Git inventory')
      }
    } else paths.push(bytes.toString())
    start = end + 1
  }
  return paths
}

function diskType(info: Stats): 'file' | 'directory' | 'symlink' | 'other' {
  if (info.isFile()) return 'file'
  if (info.isDirectory()) return 'directory'
  if (info.isSymbolicLink()) return 'symlink'
  return 'other'
}

/** Historical replacements must not be mistaken for live overlay entries. */
export function isOverlayLive(entry: CheckoutEntry): boolean {
  if (entry.type === 'missing') return false
  if (
    entry.type === 'directory' &&
    entry.headMode &&
    entry.headMode !== '160000' &&
    !entry.indexModes.includes('160000')
  )
    return false
  if (
    entry.type === 'symlink' &&
    entry.headMode &&
    entry.headMode !== '120000' &&
    !entry.listedWithoutHead
  )
    return false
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

/** Enumerate the scoped HEAD/index/untracked union and classify its live objects. */
export function checkoutInventory(
  root: string,
  options: CheckoutLsFilesOptions = {},
  env: NodeJS.ProcessEnv = process.env,
  strict = false,
): CheckoutEntry[] {
  const git = options.git ?? 'git'
  const headExists = headTreeExists(root, git, env)
  const list = (args: string[], strictPaths = strict) =>
    records(gitOutput(root, git, env, args, strict), strictPaths)
  const paths = list(listingArgs(options, headExists))
  const withoutHead = headExists ? new Set(list(listingArgs(options, false))) : new Set(paths)
  const head = new Map<string, string>()
  if (headExists) {
    for (const record of list(['ls-tree', '-r', '-z', 'HEAD'], false)) {
      const tab = record.indexOf('\t')
      if (tab !== -1) head.set(record.slice(tab + 1), record.slice(0, 6))
    }
  }
  const index = new Map<string, string[]>()
  for (const record of list(['ls-files', '--stage', '-z'], false)) {
    const tab = record.indexOf('\t')
    if (tab === -1) continue
    const path = record.slice(tab + 1)
    const modes = index.get(path) ?? []
    modes.push(record.slice(0, 6))
    index.set(path, modes)
  }
  return [...new Set(paths)].filter(Boolean).map((path) => {
    let type: CheckoutEntry['type']
    try {
      type = diskType(lstatSync(resolve(root, path)))
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
      type = 'missing'
    }
    return {
      path,
      headMode: head.get(path),
      indexModes: index.get(path) ?? [],
      listedWithoutHead: withoutHead.has(path),
      type,
    }
  })
}
