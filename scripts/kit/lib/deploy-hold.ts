/**
 * Whether the Deploy gate may move past the deployed SHA (go-silex/unkillable-kit#1121).
 *
 * It waits until every health target that `config/product/deploy-verify.json` lists for the branch
 * **at that SHA** serves it, with the sampler of Deploy verify and never the conclusion of a run: a
 * superseded run is green without showing what is served. Not served by the deadline (promotion time
 * plus `timeoutMinutes`), or a config that is unreadable or invalid: held. No such file, or no
 * target for the branch: nothing to wait for.
 */
import { spawnSync } from 'node:child_process'
import { CONFIG_PATH, isSha, parseConfig, type SourceBranch, verify } from './deploy-verify'
import { probe, promotedAt } from './deploy-verify-io'

const MAX_CONFIG_BYTES = 64 * 1024

function git(args: string[]): Buffer {
  const r = spawnSync('git', args)
  if (r.status !== 0)
    throw new Error(`git ${args.join(' ')} failed: ${String(r.stderr ?? '').trim() || r.error}`)
  return r.stdout
}

/**
 * The config at `rev`, or null when it is absent. Local objects, but the rules of
 * `read-deploy-verify-config.sh`: what Deploy verify refuses to read throws here, since only a
 * confirmed absence opts out. So each parent is a real directory, never a file or a symlink.
 */
function configAt(rev: string): string | null {
  const parts = CONFIG_PATH.split('/')
  for (let depth = 1; depth <= parts.length; depth++) {
    const path = parts.slice(0, depth).join('/')
    const entry = git(['ls-tree', '--full-tree', '--long', rev, '--', path]).toString().trim()
    if (entry === '') return null
    const [mode, , , size] = entry.split(/\s+/)
    const readable =
      depth < parts.length
        ? mode === '040000'
        : (mode === '100644' || mode === '100755') && Number(size) <= MAX_CONFIG_BYTES
    if (!readable) throw new Error(`${path} at ${rev} is not readable (mode ${mode}, size ${size})`)
  }
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
    git(['cat-file', 'blob', `${rev}:${CONFIG_PATH}`]),
  )
}

type ServedState = { kind: 'no-targets' } | { kind: 'served' } | { kind: 'held'; reason: string }

export async function awaitServed(
  repo: string,
  source: SourceBranch,
  deployed: string,
  log: (line: string) => void,
): Promise<ServedState> {
  let text: string | null
  try {
    text = configAt(deployed)
  } catch (error) {
    return { kind: 'held', reason: error instanceof Error ? error.message : String(error) }
  }
  if (text === null) return { kind: 'no-targets' }
  const parsed = parseConfig(text)
  if (!parsed.ok)
    return {
      kind: 'held',
      reason: `${CONFIG_PATH} at ${deployed} is invalid: ${parsed.errors.join('; ')}`,
    }
  const targets = parsed.config.targets[source]
  if (!targets) return { kind: 'no-targets' }

  const promoted = await promotedAt(repo, source, deployed, log)
  const deadline = (promoted?.getTime() ?? Date.now()) + parsed.config.timeoutMinutes * 60_000
  log(
    `promote-deploy: waiting for ${targets.length} target(s) to serve ${deployed} until ${new Date(deadline).toISOString()}`,
  )
  const outcome = await verify(
    { expected: deployed, targets, deadline, followTip: false },
    { now: Date.now, sleep: Bun.sleep, probe, readTip: async () => null, log },
  )
  return outcome.kind === 'served'
    ? { kind: 'served' }
    : { kind: 'held', reason: `${deployed} is not served by every target at the deadline` }
}

/**
 * Why `PAST_UNSERVED_SHA` (`named`, not empty) cannot pass the deployed SHA unserved, or null when it
 * can. It must equal the deployed SHA, so it expires with the promotion it allows.
 */
export function recoveryRefusal(
  named: string,
  event: string | undefined,
  target: string,
  deployed: string,
): string | null {
  if (event !== 'workflow_dispatch') return 'PAST_UNSERVED_SHA is accepted from a dispatch only'
  if (!isSha(named)) return 'PAST_UNSERVED_SHA is not a full lowercase SHA'
  if (named !== deployed) return `PAST_UNSERVED_SHA is ${named}, but ${target} is at ${deployed}`
  return null
}
