/**
 * Shared `git ls-files` argv for Root gate scanners that must see what HEAD still holds
 * while a removal is only staged (`git rm --cached`). Import-boundary learned this in
 * go-silex/unkillable-kit#392; other scanners that list the index alone keep the gap
 * (go-silex/unkillable-kit#394).
 *
 * Callers that need untracked files pass `untracked: true`. Pathspecs are appended after `--`.
 * Classify the result before opening working-tree files.
 */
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

/** True when `root` has a commit (so `--with-tree=HEAD` is valid). */
function headTreeExists(root: string, git: string, env: NodeJS.ProcessEnv): boolean {
  const result = spawnSync(git, ['rev-parse', '--verify', '--quiet', 'HEAD^{tree}'], {
    cwd: root,
    env,
    encoding: 'utf8',
  })
  return result.status === 0
}

/**
 * Argv for `git ls-files -z --cached …` that keeps HEAD entries while a removal is only staged.
 * Returns the arguments that follow `git`.
 */
export function checkoutLsFilesArgs(
  root: string,
  options: CheckoutLsFilesOptions = {},
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const args = ['ls-files', '-z', '--cached']
  if (options.untracked === true) args.push('--others', '--exclude-standard')
  else if (options.untracked)
    args.push('--others', `--exclude-per-directory=${options.untracked.excludePerDirectory}`)
  if (headTreeExists(root, options.git ?? 'git', env)) args.push('--with-tree=HEAD')
  if (options.pathspecs?.length) args.push('--', ...options.pathspecs)
  return args
}

export type CheckoutEntry =
  | { path: string; kind: 'head-only' | 'index-only' }
  | { path: string; kind: 'live'; type: 'file' | 'directory' | 'symlink' | 'other' }

function gitInventory(root: string, git: string, env: NodeJS.ProcessEnv, args: string[]): string {
  const result = spawnSync(
    git,
    ['-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', ...args],
    { cwd: root, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  )
  if (result.error || result.status !== 0)
    throw new Error(`git ${args[0]} failed: ${result.error?.message ?? result.stderr.trim()}`)
  return result.stdout
}

function headModes(root: string, git: string, env: NodeJS.ProcessEnv): Map<string, string> {
  const modes = new Map<string, string>()
  if (!headTreeExists(root, git, env)) return modes
  for (const record of gitInventory(root, git, env, ['ls-tree', '-r', '-z', 'HEAD']).split('\0')) {
    const tab = record.indexOf('\t')
    if (tab !== -1) modes.set(record.slice(tab + 1), record.slice(0, 6))
  }
  return modes
}

function stagedGitlinks(root: string, git: string, env: NodeJS.ProcessEnv): Set<string> {
  return new Set(
    gitInventory(root, git, env, ['ls-files', '--stage', '-z'])
      .split('\0')
      .filter((record) => record.startsWith('160000 '))
      .map((record) => record.slice(record.indexOf('\t') + 1)),
  )
}

function diskType(info: Stats): 'file' | 'directory' | 'symlink' | 'other' {
  if (info.isFile()) return 'file'
  if (info.isDirectory()) return 'directory'
  if (info.isSymbolicLink()) return 'symlink'
  return 'other'
}

function classifyEntry(
  root: string,
  path: string,
  head: () => Map<string, string>,
  gitlinks: () => Set<string>,
  listed: () => Set<string>,
): CheckoutEntry {
  let info: Stats
  try {
    info = lstatSync(resolve(root, path))
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
    return { path, kind: head().has(path) ? 'head-only' : 'index-only' }
  }
  const mode = info.isDirectory() ? head().get(path) : undefined
  if (mode && mode !== '160000' && !gitlinks().has(path)) return { path, kind: 'head-only' }
  if (info.isSymbolicLink()) {
    const headMode = head().get(path)
    if (headMode && headMode !== '120000' && !listed().has(path)) return { path, kind: 'head-only' }
  }
  return { path, kind: 'live', type: diskType(info) }
}

/** Follow live links to files for content scanners; do not read historical paths. */
export function isLiveRegularFile(root: string, entry: CheckoutEntry): boolean {
  if (entry.kind !== 'live') return false
  if (entry.type === 'file') return true
  if (entry.type !== 'symlink') return false
  try {
    return statSync(resolve(root, entry.path)).isFile()
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return false
    throw error
  }
}

/**
 * Classify an overlay listing without confusing a former HEAD file with its replacement
 * directory. An index gitlink is a live directory, not a former regular file.
 */
export function checkoutEntries(
  root: string,
  paths: readonly string[],
  options: CheckoutLsFilesOptions = {},
  env: NodeJS.ProcessEnv = process.env,
): CheckoutEntry[] {
  const git = options.git ?? 'git'
  let modes: Map<string, string> | undefined
  let links: Set<string> | undefined
  let livePaths: Set<string> | undefined
  const head = () => (modes ??= headModes(root, git, env))
  const gitlinks = () => (links ??= stagedGitlinks(root, git, env))
  const listed = () =>
    (livePaths ??= new Set(
      gitInventory(
        root,
        git,
        env,
        checkoutLsFilesArgs(root, options, env).filter((arg) => arg !== '--with-tree=HEAD'),
      ).split('\0'),
    ))
  return [...new Set(paths)]
    .filter(Boolean)
    .map((path) => classifyEntry(root, path, head, gitlinks, listed))
}
