/**
 * Shared `git ls-files` argv for Root gate scanners that must see what HEAD still holds
 * while a removal is only staged (`git rm --cached`). Import-boundary learned this in
 * go-silex/unkillable-kit#392; other scanners that list the index alone keep the gap
 * (go-silex/unkillable-kit#394).
 *
 * Callers that need untracked files pass `untracked: true`. Pathspecs are appended after `--`.
 */
import { spawnSync } from 'node:child_process'

export type CheckoutLsFilesOptions = {
  /** When true, include `--others --exclude-standard` (untracked, not ignored). */
  untracked?: boolean
  /** Optional pathspecs after `--`. */
  pathspecs?: readonly string[]
}

/** True when `root` has a commit (so `--with-tree=HEAD` is valid). */
export function headTreeExists(root: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const result = spawnSync('git', ['rev-parse', '--verify', '--quiet', 'HEAD^{tree}'], {
    cwd: root,
    env,
    encoding: 'utf8',
  })
  return result.status === 0
}

/**
 * Argv for `git ls-files -z --cached …` that keeps HEAD entries while a removal is only staged.
 * Prepend nothing: pass the returned array as the full `git` argument list after `git`.
 */
export function checkoutLsFilesArgs(
  root: string,
  options: CheckoutLsFilesOptions = {},
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const args = ['ls-files', '-z', '--cached']
  if (options.untracked) args.push('--others', '--exclude-standard')
  if (headTreeExists(root, env)) args.push('--with-tree=HEAD')
  if (options.pathspecs?.length) args.push('--', ...options.pathspecs)
  return args
}
