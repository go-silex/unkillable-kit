/**
 * Shared `git ls-files` argv for Root gate scanners that must see what HEAD still holds
 * while a removal is only staged (`git rm --cached`). Import-boundary learned this in
 * go-silex/unkillable-kit#392; other scanners that list the index alone keep the gap
 * (go-silex/unkillable-kit#394).
 *
 * Callers that need untracked files pass `untracked: true`. Pathspecs are appended after `--`.
 * Callers that open working files pass the listing through `inWorkingTree`.
 */
import { spawnSync } from 'node:child_process'
import { statSync } from 'node:fs'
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

/**
 * The listed paths that are still regular files on disk. `--with-tree=HEAD` also lists what an
 * uncommitted `git mv` or `git rm` took off disk, and a directory that replaced a former file:
 * a scanner that opens working files has nothing to read there.
 */
export function inWorkingTree(root: string, paths: readonly string[]): string[] {
  return paths.filter((path) => {
    try {
      return statSync(resolve(root, path)).isFile()
    } catch {
      return false
    }
  })
}
