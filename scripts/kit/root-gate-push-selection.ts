import { execFileSync } from 'node:child_process'
import { git, quoteReasonValue, root } from './root-gate-tooling-inputs'
import {
  type Decision,
  decide,
  NonHeadPush,
  type RunSelection,
  type Selection,
  select,
} from './root-gate-tooling-selection'

function parsePushUpdates(input: string): string[][] {
  const lines = input.trim().split('\n').filter(Boolean)
  if (lines.length === 0) throw new Error('missing push updates')
  const updates: string[][] = []
  const checkout = git(['rev-parse', '--verify', 'HEAD^{commit}']).trim()
  for (const line of lines) {
    const parts = line.split(' ')
    if (
      parts.length !== 4 ||
      !parts[0] ||
      !parts[2].startsWith('refs/') ||
      !/^[0-9a-f]{40}$/.test(parts[1]) ||
      !/^[0-9a-f]{40}$/.test(parts[3])
    )
      throw new Error('malformed push update')
    const local = parts[1]
    if (!/^0{40}$/.test(local) && local !== checkout) {
      // For annotated tags Git sends the tag object ID, not its commit ID.
      let commit: string
      try {
        commit = git(['rev-parse', '--verify', '--end-of-options', `${local}^{commit}`]).trim()
      } catch {
        throw new NonHeadPush('pushed object does not resolve to a commit')
      }
      if (commit !== checkout) throw new NonHeadPush('pushed commit is not the checked-out HEAD')
    }
    updates.push(parts)
  }
  return updates
}

function advertisedHeads(remote: string): Map<string, string> {
  const originUrls = git(['remote', 'get-url', '--push', '--all', 'origin']).trim().split('\n')
  if (originUrls.length !== 1 || (remote !== 'origin' && remote !== originUrls[0]))
    throw new Error('unknown push target')
  const result = git(['ls-remote', '--heads', remote])
  const heads = new Map<string, string>()
  for (const line of result.split('\n').filter(Boolean)) {
    const match = /^([0-9a-f]{40})\t(refs\/heads\/[^\s]+)$/.exec(line)
    if (!match || heads.has(match[2])) throw new Error('invalid remote heads')
    heads.set(match[2], match[1])
  }
  if (!heads.has('refs/heads/main')) throw new Error('remote main missing')
  return heads
}

function provePullRequest(
  remoteName: string,
  source: string,
  sha: string,
  heads: Map<string, string>,
): void {
  if (!source.startsWith('refs/heads/')) throw new Error('push source is not a branch')
  const url = git(['remote', 'get-url', '--push', remoteName]).trim()
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:)([^/]+\/[^/]+?)(?:\.git)?$/.exec(url)
  if (!match) throw new Error('unknown GitHub push target')
  const repository = match[1]
  const owner = repository.split('/')[0]
  const branch = source.slice('refs/heads/'.length)
  const response = execFileSync(
    'gh',
    [
      'api',
      '--method',
      'GET',
      `repos/${repository}/pulls`,
      '-f',
      'state=open',
      '-f',
      `head=${owner}:${branch}`,
      '-f',
      'per_page=100',
    ],
    { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  )
  const prs = JSON.parse(response)
  if (!Array.isArray(prs) || prs.length !== 1) throw new Error('PR target is ambiguous')
  const pr = prs[0]
  if (
    pr.head?.sha !== sha ||
    pr.head?.ref !== branch ||
    pr.head?.repo?.full_name !== repository ||
    pr.base?.repo?.full_name !== repository ||
    !['main', 'staging'].includes(pr.base?.ref) ||
    pr.base?.sha !== heads.get(`refs/heads/${pr.base?.ref}`)
  )
    throw new Error('PR target is unproven')
}

function pushRefReason(destination: string, deleted: boolean): string {
  const action = deleted
    ? 'deleted ref'
    : destination.startsWith('refs/heads/')
      ? 'new branch'
      : 'new ref'
  return `${action}: ${quoteReasonValue(destination)}`
}

function selectPushBase(base: string, local: string, destination: string): Selection {
  git(['merge-base', '--is-ancestor', base, local])
  const args = ['--base', base, '--head', local]
  if (destination === 'refs/heads/main') args.push('--kit-main-push')
  return select(args, true)
}

function selectPush(input: string, remoteName: string): Selection {
  const updates = parsePushUpdates(input)
  const heads = advertisedHeads(remoteName)
  const bases = [heads.get('refs/heads/main'), heads.get('refs/heads/staging')].filter(
    (base): base is string => Boolean(base),
  )
  let firstRun: RunSelection | undefined
  let pathsChecked = 0
  let basesChecked = 0
  for (const [, local, destination, remote] of updates) {
    const deleted = /^0{40}$/.test(local)
    if (deleted || /^0{40}$/.test(remote)) {
      firstRun ??= { run: true, reason: pushRefReason(destination, deleted) }
      continue
    }
    if (heads.get(destination) !== remote) throw new Error('push destination changed')
    provePullRequest(remoteName, destination, remote, heads)
    for (const base of [remote, ...bases]) {
      // Keep checking later comparisons and updates even after selection: they can still fail.
      const selection = selectPushBase(base, local, destination)
      if (selection.run) firstRun ??= selection
      else if (!firstRun) {
        pathsChecked += selection.pathsChecked
        basesChecked++
      }
    }
  }
  return (
    firstRun ?? { run: false, pathsChecked, push: { updates: updates.length, bases: basesChecked } }
  )
}

/** What the pre-push hook of the Kit or of a Product asks, with the updates that Git passes it. */
export function decidePush(
  updates: string,
  remoteName: string,
  note: (line: string) => void,
): Decision {
  return decide(() => selectPush(updates, remoteName), note)
}
