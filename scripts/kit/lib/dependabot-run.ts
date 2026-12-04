import type { Repo } from './head-authorization.ts'
import type { PullRequest, WorkflowRun } from './merge-gate.ts'
import type { Reader } from './merge-gate-github.ts'

const DEPENDABOT = 49699333
const CI_PATH = '.github/workflows/ci.yml'
const SHA = /^[0-9a-f]{40}$/
const positive = (id: unknown): id is number =>
  typeof id === 'number' && Number.isSafeInteger(id) && id > 0

type DependabotPull = PullRequest & {
  head: { sha: string; ref: string; repo: { id: number } }
  base: { sha: string; ref: string; repo: { id: number } }
  user: { id: number }
}

function sameRepositorySource(run: WorkflowRun, receiverOwner: string) {
  const repositoryId = run.repository?.id
  const owner = run.repository?.owner?.login
  const branch = run.head_branch
  if (
    !positive(repositoryId) ||
    typeof owner !== 'string' ||
    owner.toLowerCase() !== receiverOwner.toLowerCase() ||
    typeof branch !== 'string' ||
    !branch ||
    typeof run.head_sha !== 'string' ||
    !SHA.test(run.head_sha)
  )
    throw new Error('Incomplete source CI run identity')
  if (run.head_repository?.id !== repositoryId) return null
  return { repositoryId, owner, branch }
}

async function pullOnBranch(github: Reader, repo: Repo, head: string) {
  // Compare across closed PRs too: a newer PR reusing the source branch is not
  // evidence that the earlier run was for that PR. Some runs have no association.
  const response = await github.rest.pulls.list({
    ...repo,
    state: 'all',
    head,
    per_page: 100,
    page: 1,
  })
  if (!Array.isArray(response.data)) throw new Error('Invalid Dependabot source branch listing')
  if (response.data.length > 1 || /rel="next"/.test(response.headers?.link ?? ''))
    throw new Error('Multiple PRs use the Dependabot source branch')
  const candidate = response.data[0]
  if (!candidate) return null
  if (!positive(candidate.number)) throw new Error('Invalid Dependabot PR number')
  const { data: pr } = await github.rest.pulls.get({ ...repo, pull_number: candidate.number })
  if (pr.number !== candidate.number || !positive(pr.id))
    throw new Error('Wrong Dependabot PR returned by GitHub')
  return pr
}

/** Resolve a CI wakeup from GitHub, independently of any PR association in the event. */
export async function resolveDependabotPull(
  github: Reader,
  repo: Repo,
  runId: number,
  state: 'open' | 'all',
  firstAttempt = false,
): Promise<DependabotPull | null> {
  if (!positive(runId)) throw new Error('Invalid source CI run ID')
  const { data: run } = await github.rest.actions.getWorkflowRun({ ...repo, run_id: runId })
  if (run.id !== runId) throw new Error('Wrong source CI run')
  if (
    run.path !== CI_PATH ||
    run.event !== 'pull_request' ||
    run.status !== 'completed' ||
    (firstAttempt && run.run_attempt !== 1)
  )
    return null

  const source = sameRepositorySource(run, repo.owner)
  if (!source) return null
  const { repositoryId, owner, branch } = source
  const pr = await pullOnBranch(github, repo, `${owner}:${branch}`)
  if (!pr) return null
  if (
    pr.user?.id !== DEPENDABOT ||
    pr.head?.repo?.id !== repositoryId ||
    pr.head.ref !== branch ||
    pr.head.sha !== run.head_sha ||
    (state === 'open' && (pr.state !== 'open' || pr.draft !== false))
  )
    return null
  if (pr.base?.repo?.id !== repositoryId || !pr.base.ref || !SHA.test(pr.base.sha ?? ''))
    throw new Error('Incomplete Dependabot PR base identity')
  return pr as DependabotPull
}
