import { KitAppsError } from './kit-apps.ts'
import type { Git } from './kit-upgrade-omissions.ts'

export function parseUpgradeArgs(args: string[]) {
  // A verified App mode is an operator attestation for one immutable Kit tip, never a default.
  if (args[0] === '--app-mode-verified-for') {
    const tip = args[1]
    if (args.length === 2 && /^[0-9a-f]{40}$/.test(tip))
      return { check: false, ref: tip, verifiedFor: tip }
    return
  }
  let check = false
  let ref: string | undefined
  for (let i = 0; i < args.length; i++) {
    const value = args[i + 1]
    if (args[i] === '--check' && !check) check = true
    else if (args[i] === '--ref' && ref === undefined && value && !value.startsWith('-')) {
      ref = value
      i++
    } else return
  }
  return { check, ref }
}

export async function resolveTip(git: Git) {
  // rev-parse alone also tries refs/heads/<name>; require the exact tracking ref.
  const ref = await git.quiet('show-ref', '--verify', '--hash', 'refs/remotes/upstream/main')
  if (ref.code !== 0)
    throw new KitAppsError(
      'refs/remotes/upstream/main is missing; add the upstream remote and fetch it',
    )
  const tip = await git.read('rev-parse', '--verify', '--quiet', `${ref.out}^{commit}`)
  if (tip.code !== 0)
    throw new KitAppsError('refs/remotes/upstream/main does not point to a commit')
  return tip.out
}

const refresh = '--ref reads local refs only; run git fetch upstream to refresh them'

async function resolveTarget(ref: string | undefined, git: Git) {
  const main = await resolveTip(git)
  if (ref === undefined) return main
  let id = ref
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(ref)) {
    // Only the exact tag: rev-parse would also accept branches, abbreviations and revision syntax.
    const tag = await git.quiet('show-ref', '--verify', '--hash', `refs/tags/${ref}`)
    if (tag.code !== 0)
      throw new KitAppsError(`--ref ${ref} is neither a local tag nor a full commit ID; ${refresh}`)
    id = tag.out
  }
  const target = await git.quiet('rev-parse', '--verify', '--quiet', `${id}^{commit}`)
  if (target.code !== 0)
    throw new KitAppsError(`--ref ${ref} does not resolve to a local commit; ${refresh}`)
  const reachable = await git.read('merge-base', '--is-ancestor', target.out, main)
  if (reachable.code === 1)
    throw new KitAppsError(
      `--ref ${ref} is not reachable from the cached upstream/main; ${refresh}`,
    )
  if (reachable.code !== 0)
    throw new KitAppsError(
      `cannot check that --ref ${ref} is reachable from upstream/main (git merge-base failed; see the error above)`,
    )
  return target.out
}

// A check or a refused ref must leave no write: any fetch, lazy ones included, would come first.
export async function resolveLocally(
  check: boolean,
  ref: string | undefined,
  env: NodeJS.ProcessEnv,
  git: Git,
) {
  const { GIT_NO_LAZY_FETCH, GIT_ALLOW_PROTOCOL } = env
  env.GIT_NO_LAZY_FETCH = '1'
  // Git before 2.45 ignores that variable; an empty protocol allowlist refuses any transport.
  env.GIT_ALLOW_PROTOCOL = ''
  const tip = await resolveTarget(ref, git)
  if (!check) {
    // The merge of an accepted ref may still need objects a partial clone lacks.
    for (const [name, value] of Object.entries({ GIT_NO_LAZY_FETCH, GIT_ALLOW_PROTOCOL })) {
      if (value === undefined) delete env[name]
      else env[name] = value
    }
  }
  return tip
}
