import type { Repo } from './head-authorization.ts'
import type { GitHubPort, MergerPort, PullRequest } from './merge-gate.ts'

// GitHub's synchronous merge endpoint refuses a PR that belongs to a stack.
const STACKED_REFUSAL = /stacked PRs/i
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * Merges the PR pinned to `sha`, or holds it when GitHub tracks it in a stack. The hold never
 * unstacks, retargets or merges asynchronously: unstacking changes every PR in the stack, so the
 * operator decides. Any other merge error, including 409, propagates unchanged.
 */
export async function mergeUnlessStacked(
  github: GitHubPort,
  merger: MergerPort,
  repo: Repo,
  pr: PullRequest,
  sha: string,
  core: { warning: (message: string) => void },
  stacked: string[],
) {
  if (!pr.stack) {
    try {
      // GitHub checks the head on write. The target read is not atomic with the merge.
      await merger.rest.pulls.merge({ ...repo, pull_number: pr.number, merge_method: 'merge', sha })
      return true
    } catch (error) {
      if (!STACKED_REFUSAL.test(errorText(error))) throw error
    }
  }
  const tag = `PR #${pr.number}`
  const then = 'then re-dispatch Merge on Green on the default branch'
  let stack: string
  let steps: string
  try {
    const number = await stackNumber(github, repo, pr)
    stack = `stack #${number}`
    steps = `run \`gh stack unstack ${number}\`, ${then}`
  } catch (error) {
    stack = `stack number unreadable: ${errorText(error)}`
    steps = `find the stack with \`gh api 'repos/${repo.owner}/${repo.repo}/stacks?pull_request=${pr.number}'\`, run \`gh stack unstack <stack-number>\`, ${then}`
  }
  stacked.push(`${tag} (${stack})`)
  core.warning(
    `${tag}: held, GitHub stack (${stack}) — the merge endpoint refuses stacked PRs. Retargeting does not dissolve a stack: ${steps}. The receipt stays valid if the head does not change.`,
  )
  return false
}

/** The run failure for held candidates, or null when none was held. */
export function landingFailure({ stale, stacked }: { stale: string[]; stacked: string[] }) {
  if (!(stale.length || stacked.length)) return null
  const reasons = []
  if (stale.length)
    reasons.push(`Merge refused: evaluated revision is no longer the head — ${stale.join(', ')}.`)
  if (stacked.length) reasons.push(`Merge held, GitHub stack: ${stacked.join(', ')}.`)
  return `${reasons.join(' ')} Other candidates may have merged.`
}

// The single-PR read can omit `stack`; the open-PR list for the head branch still carries it.
async function stackNumber(github: GitHubPort, repo: Repo, pr: PullRequest) {
  if (pr.stack) return pr.stack.number
  const owner = pr.head.repo?.owner?.login
  if (!(owner && pr.head.ref)) throw new Error('head branch unknown')
  const pulls = await github.paginate(github.rest.pulls.list, {
    ...repo,
    state: 'open',
    head: `${owner}:${pr.head.ref}`,
    per_page: 100,
  })
  const number = pulls.find((pull) => pull.number === pr.number)?.stack?.number
  if (!Number.isSafeInteger(number)) throw new Error('stack absent from the open PR list')
  return number as number
}
