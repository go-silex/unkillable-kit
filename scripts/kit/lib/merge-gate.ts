import {
  type AuthorizationPull,
  type GateAuthorization,
  matchesId,
  type Reader,
  type Repo,
  readAuthorization,
} from './head-authorization.ts'
import type {
  Policy as AuthorizationPolicy,
  AuthorizationRecord,
} from './head-authorization-core.ts'
import { selectLatestRun } from './latest-run.ts'
import { INHERITANCE_MARKER, PRODUCT_CONFIG, parseDeclaration } from './product-declaration.ts'

type AuthorizationReceipt = { id: number; body: string }
type Core = {
  info: (message: string) => void
  notice: (message: string, properties?: { title?: string }) => void
  warning: (message: string) => void
  error: (message: string) => void
}
type CheckRun = {
  id?: number
  name: string
  status: string
  conclusion: string | null
  app?: { slug: string } | null
  check_suite?: { id: number } | null
}
type Job = { id?: number; name: string; status: string; conclusion: string | null }
export type WorkflowRun = {
  id: number
  workflow_id?: number
  check_suite_id?: number
  path: string
  head_sha: string
  status: string | null
  conclusion: string | null
  run_attempt?: number
  event?: string
  head_branch?: string
  head_repository?: { id: number } | null
  created_at?: string
  repository?: { id: number; owner: { login: string } }
}
type IndexedRun = WorkflowRun & { workflow_id: number; check_suite_id: number }
type PullHead = {
  sha: string
  ref?: string
  repo?: { id: number; owner?: { login: string } } | null
}
type PullSummary = {
  number: number
  state: string
  draft?: boolean
  merged?: boolean
  base: { ref: string; sha?: string; repo?: { id: number } }
  labels?: { name: string }[] | null
  user?: { login: string } | null
  head?: PullHead
  stack?: { number: number } | null
}
export type PullRequest = PullSummary &
  AuthorizationPull & {
    mergeable: boolean | null
    head: PullHead
    title?: string
    body?: string | null
    html_url?: string
  }
type Side = { inheritance: boolean; gate: string | null }
type ListBody<R> =
  | R[]
  | { total_count: number; workflow_runs: R[] }
  | { total_count: number; jobs: R[] }
  | { total_count: number; check_runs: R[] }
type Response<T> = { data: T; headers?: { link?: string } }
type Pagination = { per_page: number; page?: number }
type History = {
  repository?: {
    fullDatabaseId?: unknown
    pullRequest?: {
      fullDatabaseId?: unknown
      number: number
      baseRefName?: string
      headRefName?: string
      headRefOid: string
      headRepository?: { databaseId: number } | null
      timelineItems?: {
        nodes: ({ __typename?: string; createdAt?: unknown } | null)[]
        pageInfo?: { hasNextPage: boolean }
      }
    } | null
  } | null
}
export type GitHubPort = {
  paginate: <P, R>(
    endpoint: (params: P) => Promise<Response<ListBody<R>>>,
    params: P,
  ) => Promise<R[]>
  graphql: Reader['graphql'] &
    ((query: string, variables: Repo & { number: number }) => Promise<History>)
  rest: {
    pulls: {
      list: (
        params: Repo & Pagination & { state: string; head?: string },
      ) => Promise<Response<PullSummary[]>>
      get: (params: Repo & { pull_number: number }) => Promise<Response<PullRequest>>
    }
    checks: {
      listForRef: (
        params: Repo & Pagination & { ref: string; filter?: string },
      ) => Promise<Response<{ total_count: number; check_runs: CheckRun[] }>>
    }
    repos: Reader['rest']['repos'] & {
      getContent: (
        params: Repo & { path: string; ref: string; mediaType: { format: string } },
      ) => Promise<Response<unknown>>
      getCombinedStatusForRef: (
        params: Repo & { ref: string },
      ) => Promise<Response<{ total_count: number; state: string }>>
    }
    issues: Reader['rest']['issues']
    actions: {
      listWorkflowRunsForRepo: (
        params: Repo & Pagination & { head_sha: string },
      ) => Promise<Response<{ total_count: number; workflow_runs: WorkflowRun[] }>>
      listJobsForWorkflowRunAttempt: (
        params: Repo & Pagination & { run_id: number; attempt_number: number },
      ) => Promise<Response<{ total_count: number; jobs: Job[] }>>
      getWorkflowRun: (params: Repo & { run_id: number }) => Promise<Response<WorkflowRun>>
    }
  }
}
export type MergerPort = {
  rest: {
    pulls: {
      merge: (
        params: Repo & { pull_number: number; merge_method: string; sha: string },
      ) => Promise<unknown>
    }
  }
}
type GateApi = {
  resolveCommit: (ref: string) => Promise<string>
  readFiles: (ref: string, paths: string[]) => Promise<Array<string | null>>
  listWorkflowRuns: (sha: string) => Promise<WorkflowRun[]>
  listJobs: (runId: number, attempt: number) => Promise<Job[]>
  getWorkflowRun: (runId: number) => Promise<WorkflowRun>
}
type EventPayload = {
  inputs?: { pr?: string }
  pull_request?: { number: number }
  workflow_run?: { pull_requests?: Array<{ number: number }> }
}

const SELF_JOB = 'merge-on-green'
const MERGE_BASES = new Set(['main', 'staging'])
const PASSING = new Set(['success', 'neutral', 'skipped'])
const OPEN_PR_LIST = 'open PR list'
const MERGEABLE_READS = 6
const MERGEABLE_WAIT_MS = 3000
const SHA = /^[0-9a-f]{40}$/i
const REVIEW_LIFECYCLE_HOLD = 'review authorization predates PR lifecycle change'
// GitHub's synchronous merge endpoint refuses a PR that belongs to a stack.
const STACKED_REFUSAL = /stacked PRs/i

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))
const httpStatus = (error: unknown) =>
  error !== null && typeof error === 'object' && 'status' in error ? error.status : undefined
const lineSafe = (core: Core): Core => ({
  ...core,
  info: (message) => core.info(message.replace(/\r/g, '\\r').replace(/\n/g, '\\n')),
})

function ineligible(pr: PullSummary) {
  if (pr.state !== 'open') return `not open (${pr.state})`
  if (pr.draft) return 'draft'
  if (pr.merged) return 'already merged'
  if (!MERGE_BASES.has(pr.base.ref)) return `base '${pr.base.ref}' is not main|staging`
  return null
}

function validSha(value: unknown, name: string) {
  if (typeof value !== 'string' || !SHA.test(value)) {
    throw new Error(`${name} did not resolve to an immutable 40-hex SHA`)
  }
  return value.toLowerCase()
}
const positive = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0

type CompletePage<K extends string, R> = { total_count: number } & Record<K, R[]>

function pageTotal<K extends string, R>(
  body: CompletePage<K, R>,
  key: K,
  total: number | undefined,
) {
  if (
    !(body && Number.isSafeInteger(body.total_count)) ||
    body.total_count < 0 ||
    !Array.isArray(body[key])
  )
    throw new Error(`invalid ${key} page`)
  if (total !== undefined && total !== body.total_count)
    throw new Error(`${key} changed during pagination`)
  return body.total_count
}

// A missing total, truncated page, or GitHub's result cap cannot prove freshness.
async function complete<P, K extends string, R>(
  endpoint: (params: P & Pagination) => Promise<Response<CompletePage<K, R>>>,
  params: P,
  key: K,
): Promise<R[]> {
  const rows: R[] = []
  let total: number | undefined
  for (let page = 1; ; page++) {
    const response = await endpoint({ ...params, per_page: 100, page })
    const body = response.data
    total = pageTotal(body, key, total)
    rows.push(...body[key])
    const next = /rel="next"/.test(response.headers?.link || '')
    if (!next) break
    if (!body[key].length || rows.length >= total) throw new Error(`invalid ${key} pagination`)
  }
  if (rows.length !== total || rows.length >= 1000) throw new Error(`incomplete ${key} pagination`)
  return rows
}

class CheckHold extends Error {}

type PullContext = { branch: string; repoId: number; owner: string; sha: string }
function producerKey(run: IndexedRun, context: PullContext | null) {
  if (
    context &&
    run.event === 'pull_request' &&
    run.head_sha === context.sha &&
    run.head_branch === context.branch &&
    run.head_repository?.id === context.repoId
  )
    return `pr:${run.workflow_id}`
  return `run:${run.id}`
}

function indexActionRuns(runs: WorkflowRun[], head: string, context: PullContext | null) {
  const bySuite = new Map<number, IndexedRun>()
  const latest = new Map<string, IndexedRun>()
  const paths = new Map<number, string>()
  const pathOwners = new Map<string, number>()
  const ids = new Map<number, IndexedRun>()
  for (const input of runs) {
    const run = input as IndexedRun
    if (
      !(positive(run.id) && positive(run.workflow_id) && positive(run.check_suite_id)) ||
      run.head_sha !== head ||
      typeof run.path !== 'string' ||
      !run.path ||
      ids.has(run.id) ||
      bySuite.has(run.check_suite_id)
    )
      throw new Error('invalid Actions run identity')
    ids.set(run.id, run)
    if (
      (paths.has(run.workflow_id) && paths.get(run.workflow_id) !== run.path) ||
      (pathOwners.has(run.path) && pathOwners.get(run.path) !== run.workflow_id)
    )
      throw new Error('ambiguous Actions workflow path')
    paths.set(run.workflow_id, run.path)
    pathOwners.set(run.path, run.workflow_id)
    bySuite.set(run.check_suite_id, run)
    const key = producerKey(run, context)
    const current = latest.get(key)
    if (!current || current.id < run.id) latest.set(key, run)
  }
  return { bySuite, latest, paths, ids, context }
}

const SELF_WORKFLOW = '.github/workflows/merge-on-green.yml'
const REQUIRED_CHECK = /^(ci|validate-full|lint-typecheck-test)$|TruffleHog|Secret scan/i

type RunIndex = ReturnType<typeof indexActionRuns>

function actionSuites(checks: CheckRun[]) {
  const suites = new Set<number>()
  for (const check of checks) {
    if (check.app === null || check.app === undefined) continue // Unknown providers remain conservative.
    if (typeof check.app.slug !== 'string' || !check.app.slug)
      throw new Error('invalid check provider')
    if (check.app.slug !== 'github-actions') continue
    if (!positive(check.check_suite?.id)) throw new Error('invalid Actions check suite')
    suites.add(check.check_suite.id)
  }
  return suites
}

function actionProducers(suites: Set<number>, index: RunIndex) {
  const workflows = new Set<number>()
  const producers = new Set<string>()
  for (const suite of suites) {
    const run = index.bySuite.get(suite)
    if (run === undefined) throw new Error('unmatched Actions suite')
    workflows.add(run.workflow_id)
    producers.add(producerKey(run, index.context))
  }
  for (const [key, run] of index.latest) {
    if (key.startsWith('pr:') && workflows.has(run.workflow_id)) producers.add(key)
  }
  return producers
}

async function attemptJobs(github: GitHubPort, repo: Repo, run: IndexedRun) {
  if (!positive(run.run_attempt)) throw new Error('Actions run has no valid attempt')
  return complete(
    github.rest.actions.listJobsForWorkflowRunAttempt,
    {
      ...repo,
      run_id: run.id,
      attempt_number: run.run_attempt,
    },
    'jobs',
  )
}

type ProvenJobs = Map<number, Set<number | undefined>>
async function latestProducerJobs(
  github: GitHubPort,
  repo: Repo,
  producers: Set<string>,
  index: RunIndex,
) {
  const proven: ProvenJobs = new Map()
  const jobs: Job[] = []
  for (const producer of producers) {
    // Every producer was derived from the same indexed run list.
    const run = index.latest.get(producer) as IndexedRun
    if (run.path === SELF_WORKFLOW) continue
    if (!positive(run.run_attempt)) throw new Error('Actions run has no valid attempt')
    if (run.status !== 'completed' || !PASSING.has(run.conclusion as string))
      throw new CheckHold(`Actions run ${run.status === 'completed' ? run.conclusion : run.status}`)
    const current = await attemptJobs(github, repo, run)
    if (!current.length) throw new CheckHold('Actions run has no jobs')
    if (
      current.some(
        (job) =>
          !positive(job.id) ||
          typeof job.name !== 'string' ||
          !job.name ||
          typeof job.status !== 'string',
      )
    )
      throw new Error('invalid Actions jobs')
    proven.set(run.check_suite_id, new Set(current.map((job) => job.id)))
    jobs.push(...current)
  }
  return { proven, jobs }
}

async function proveOlderJobs(
  github: GitHubPort,
  repo: Repo,
  suites: Set<number>,
  index: RunIndex,
  proven: ProvenJobs,
) {
  for (const suite of suites) {
    const run = index.bySuite.get(suite) as IndexedRun
    if (index.paths.get(run.workflow_id) === SELF_WORKFLOW || proven.has(suite)) continue
    const jobs = await attemptJobs(github, repo, run)
    if (jobs.some((job) => !positive(job.id))) throw new Error('invalid old Actions job identity')
    proven.set(suite, new Set(jobs.map((job) => job.id)))
  }
}

function pruneProvenChecks(checks: CheckRun[], index: RunIndex, proven: ProvenJobs, jobs: Job[]) {
  // actionSuites and actionProducers already established these check-to-run links.
  const suiteId = (check: CheckRun) => (check.check_suite as { id: number }).id
  const runFor = (check: CheckRun) => index.bySuite.get(suiteId(check)) as IndexedRun
  const result = checks.filter(
    (check) => check.app?.slug !== 'github-actions' || runFor(check).path === SELF_WORKFLOW,
  )
  result.push(...jobs)
  for (const check of checks) {
    if (check.app?.slug !== 'github-actions') continue
    const run = runFor(check)
    if (!proven.get(suiteId(check))?.has(check.id)) {
      if (run.path !== SELF_WORKFLOW) result.push(check)
      continue
    }
    const latest = index.latest.get(producerKey(run, index.context)) as IndexedRun
    if (
      REQUIRED_CHECK.test(check.name || '') &&
      !jobs.some((job) => job.name === check.name && proven.get(latest.check_suite_id)?.has(job.id))
    )
      throw new CheckHold('required Actions check missing from latest attempt')
  }
  return result
}

const runIdentity = (run: IndexedRun | undefined) =>
  run &&
  JSON.stringify([
    run.id,
    run.workflow_id,
    run.path,
    run.head_sha,
    run.check_suite_id,
    run.run_attempt,
    run.status,
    run.conclusion,
    run.event,
    run.head_branch,
    run.head_repository?.id,
  ])

function verifyRunIdentities(before: RunIndex, after: RunIndex) {
  for (const runId of new Set([...before.ids.keys(), ...after.ids.keys()])) {
    const previous = before.ids.get(runId)
    const current = after.ids.get(runId)
    if (
      (!previous || previous.path === SELF_WORKFLOW) &&
      (!current || current.path === SELF_WORKFLOW)
    )
      continue
    if (runIdentity(previous) !== runIdentity(current))
      throw new CheckHold('Actions run changed after jobs')
  }
}

function possibleContext(runs: WorkflowRun[], pr: PullRequest, sha: string): PullContext | null {
  const branch = pr.head?.ref
  const repoId = pr.head?.repo?.id
  const owner = pr.head?.repo?.owner?.login
  if (
    typeof branch !== 'string' ||
    !branch ||
    !positive(repoId) ||
    typeof owner !== 'string' ||
    !owner
  )
    return null
  const counts = new Map<number | undefined, number>()
  for (const run of runs) {
    if (
      run.event !== 'pull_request' ||
      run.head_sha !== sha ||
      run.head_branch !== branch ||
      run.head_repository?.id !== repoId
    )
      continue
    counts.set(run.workflow_id, (counts.get(run.workflow_id) ?? 0) + 1)
  }
  if (![...counts.values()].some((count) => count >= 2)) return null
  return { branch, repoId, owner, sha }
}

async function proveUniqueHead(
  github: GitHubPort,
  repo: Repo,
  pr: PullRequest,
  context: PullContext,
) {
  const response = await github.rest.pulls.list({
    ...repo,
    state: 'all',
    head: `${context.owner}:${context.branch}`,
    per_page: 100,
    page: 1,
  })
  if (!Array.isArray(response.data)) throw new Error('invalid head PR listing')
  if (response.data.length >= 100 || /rel="next"/.test(response.headers?.link || '')) return false
  if (response.data.length !== 1) return false
  const only = response.data[0]
  return (
    only.number === pr.number &&
    only.head?.ref === context.branch &&
    only.head?.repo?.id === context.repoId &&
    only.head?.sha === context.sha
  )
}

async function unchangedBase(
  github: GitHubPort,
  repo: Repo,
  assessed: PullRequest,
  context: PullContext,
) {
  const query = `query MergeGateBaseHistory($owner: String!, $repo: String!, $number: Int!) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $number) {
        number baseRefName headRefName headRefOid headRepository { databaseId }
        timelineItems(first: 1, itemTypes: [BASE_REF_CHANGED_EVENT, BASE_REF_DELETED_EVENT, AUTOMATIC_BASE_CHANGE_SUCCEEDED_EVENT]) {
          nodes { __typename } pageInfo { hasNextPage }
        }
      }
    }
  }`
  const response = await github.graphql(query, { ...repo, number: assessed.number })
  const pr = response?.repository?.pullRequest
  const timeline = pr?.timelineItems
  if (
    pr?.number !== assessed.number ||
    pr.baseRefName !== assessed.base.ref ||
    pr.headRefName !== context.branch ||
    pr.headRefOid !== context.sha ||
    pr.headRepository?.databaseId !== context.repoId ||
    !timeline ||
    !Array.isArray(timeline.nodes) ||
    typeof timeline.pageInfo?.hasNextPage !== 'boolean' ||
    timeline.nodes.length > 1
  )
    throw new Error('invalid base history proof')
  if (timeline.nodes.length === 0 && !timeline.pageInfo.hasNextPage) return true
  if (
    timeline.nodes.length === 1 &&
    ['BaseRefChangedEvent', 'BaseRefDeletedEvent', 'AutomaticBaseChangeSucceededEvent'].includes(
      timeline.nodes[0]?.__typename as string,
    )
  )
    return false
  throw new Error('incomplete base history proof')
}

async function currentChecks(
  github: GitHubPort,
  repo: Repo,
  head: string,
  pr: PullRequest,
): Promise<CheckRun[]> {
  const checks = await complete(
    github.rest.checks.listForRef,
    { ...repo, ref: head, filter: 'latest' },
    'check_runs',
  )
  const suites = actionSuites(checks)
  if (!suites.size) return checks
  const listRuns = () =>
    complete(
      github.rest.actions.listWorkflowRunsForRepo,
      { ...repo, head_sha: head },
      'workflow_runs',
    )
  const runs = await listRuns()
  const candidate = possibleContext(runs, pr, head)
  const context =
    candidate &&
    (await proveUniqueHead(github, repo, pr, candidate)) &&
    (await unchangedBase(github, repo, pr, candidate))
      ? candidate
      : null
  const index = indexActionRuns(runs, head, context)
  const producers = actionProducers(suites, index)
  const { proven, jobs } = await latestProducerJobs(github, repo, producers, index)
  await proveOlderJobs(github, repo, suites, index, proven)
  const result = pruneProvenChecks(checks, index, proven, jobs)
  verifyRunIdentities(index, indexActionRuns(await listRuns(), head, context))
  return result
}

async function currentChecksResult(
  github: GitHubPort,
  repo: Repo,
  head: string,
  pr: PullRequest,
): Promise<{ checks: CheckRun[]; reason: null } | { checks: null; reason: string }> {
  try {
    return { checks: await currentChecks(github, repo, head, pr), reason: null }
  } catch (error) {
    if (error instanceof CheckHold) return { checks: null, reason: error.message }
    throw error
  }
}

function fromGitHub(github: GitHubPort, repo: Repo): GateApi {
  const resolveCommit = async (ref: string): Promise<string> => {
    const { data } = await github.rest.repos.getCommit({
      ...repo,
      ref,
      mediaType: { format: 'sha' },
    })
    const sha =
      typeof data === 'string'
        ? data
        : data !== null && typeof data === 'object' && 'sha' in data
          ? data.sha
          : undefined
    return validSha(sha, ref)
  }
  const readFile = async (ref: string, path: string): Promise<string | null> => {
    try {
      const { data } = await github.rest.repos.getContent({
        ...repo,
        path,
        ref,
        mediaType: { format: 'raw' },
      })
      if (typeof data !== 'string') throw new Error(`${path} at ${ref} is not a file`)
      return data
    } catch (error) {
      if (httpStatus(error) === 404) return null
      throw error
    }
  }
  const readFiles = async (ref: string, paths: string[]): Promise<Array<string | null>> =>
    Promise.all(paths.map((path) => readFile(ref, path)))
  const listWorkflowRuns = (sha: string): Promise<WorkflowRun[]> =>
    github.paginate(github.rest.actions.listWorkflowRunsForRepo, {
      ...repo,
      head_sha: sha,
      per_page: 100,
    })
  const listJobs = (runId: number, attempt: number): Promise<Job[]> =>
    github.paginate(github.rest.actions.listJobsForWorkflowRunAttempt, {
      ...repo,
      run_id: runId,
      attempt_number: attempt,
      per_page: 100,
    })
  const getWorkflowRun = async (runId: number): Promise<WorkflowRun> =>
    (await github.rest.actions.getWorkflowRun({ ...repo, run_id: runId })).data
  return { resolveCommit, readFiles, listWorkflowRuns, listJobs, getWorkflowRun }
}

async function readSide(api: GateApi, ref: string): Promise<Side> {
  const [inheritance, gate] = await api.readFiles(ref, [INHERITANCE_MARKER, PRODUCT_CONFIG])
  return { inheritance: inheritance !== null, gate }
}

function declaredWorkflows(base: Side, head: Side): { paths: string[]; problems: string[] } {
  const productMode =
    base.inheritance || head.inheritance || base.gate !== null || head.gate !== null
  if (!productMode) return { paths: [], problems: [] }
  const paths: string[] = []
  const problems: string[] = []
  const sides: Array<['base' | 'head', Side]> = [
    ['base', base],
    ['head', head],
  ]
  for (const [name, side] of sides) {
    if (name === 'base' && side.gate === null) continue
    const parsed = parseDeclaration(side.gate, true)
    for (const finding of parsed.findings) problems.push(`${name}: ${finding.refusal}`)
    for (const path of parsed.product) if (!paths.includes(path)) paths.push(path)
  }
  return { paths, problems }
}

async function workflowHolds(
  api: GateApi,
  path: string,
  head: string,
  runs: WorkflowRun[],
): Promise<string[]> {
  const name = path.replace(/^\.github\/workflows\//, '')
  const run = selectLatestRun(runs, path)
  if (!run) return [`${name}=missing`]
  if (run.head_sha !== head) return [`${name}=wrong head`]
  if (run.status !== 'completed') return [`${name}=${run.status}`]
  if (run.conclusion !== 'success') return [`${name}=${run.conclusion}`]
  const attempt = run.run_attempt
  if (attempt === undefined || !Number.isSafeInteger(attempt) || attempt < 1)
    return [`${name}=no valid run attempt`]
  const jobs = await api.listJobs(run.id, attempt)
  const current = await api.getWorkflowRun(run.id)
  if (current.id !== run.id || current.path !== run.path || current.head_sha !== head) {
    return [`${name}=run changed`]
  }
  if (current.run_attempt !== attempt) return [`${name}=attempt changed`]
  if (current.status !== 'completed') return [`${name}=${current.status}`]
  if (current.conclusion !== 'success') return [`${name}=${current.conclusion}`]
  if (!jobs.length) return [`${name}=no jobs`]
  return jobs
    .filter((job) => job.status !== 'completed' || job.conclusion !== 'success')
    .map(
      (job) => `${name}: ${job.name}=${job.status === 'completed' ? job.conclusion : job.status}`,
    )
}

async function productHold(
  api: GateApi,
  { base, head }: { base: string; head: string },
): Promise<string[]> {
  const [baseSha, headSha] = await Promise.all([
    api.resolveCommit(base),
    api.resolveCommit(validSha(head, 'head')),
  ])
  if (headSha !== validSha(head, 'head')) throw new Error('head resolved to a different commit')
  const [baseSide, headSide] = await Promise.all([readSide(api, baseSha), readSide(api, headSha)])
  const declared = declaredWorkflows(baseSide, headSide)
  if (declared.problems.length || !declared.paths.length) return declared.problems
  const runs = await api.listWorkflowRuns(headSha)
  const holds: string[] = []
  for (const path of declared.paths) holds.push(...(await workflowHolds(api, path, headSha, runs)))
  return holds
}

const DISPATCH_PR = /^[1-9][0-9]*$/

function eventPrs(payload: EventPayload): { numbers: number[]; rejected: string | null } {
  const requested = payload.inputs?.pr
  if (requested) {
    const number = Number(requested)
    return DISPATCH_PR.test(requested) && Number.isSafeInteger(number)
      ? { numbers: [number], rejected: null }
      : { numbers: [], rejected: requested }
  }
  if (payload.pull_request) return { numbers: [payload.pull_request.number], rejected: null }
  return {
    numbers: (payload.workflow_run?.pull_requests || []).map((pr) => pr.number),
    rejected: null,
  }
}

async function currentPull(github: GitHubPort, repo: Repo, number: number) {
  for (let read = 1; ; read++) {
    const { data: pr } = await github.rest.pulls.get({ ...repo, pull_number: number })
    if (pr.mergeable !== null || ineligible(pr) || read === MERGEABLE_READS) return pr
    await new Promise((resolve) => setTimeout(resolve, MERGEABLE_WAIT_MS))
  }
}

async function assessHead(pr: PullRequest, gate: GateApi, number: number, expectedSha?: string) {
  const tag = `PR #${number}`
  const reason = ineligible(pr)
  if (reason) return { sha: null, reason }
  if (pr.mergeable === false) return { sha: null, reason: 'conflict' }
  if (pr.mergeable === null) return { sha: null, reason: 'mergeability computing' }
  const reportedSha = validSha(pr.head.sha, `${tag} head`)
  const sha = await gate.resolveCommit(reportedSha)
  if (sha !== reportedSha) throw new Error(`${tag} head resolved to a different commit`)
  if (expectedSha && sha !== validSha(expectedSha, `${tag} queued head`))
    return { sha: null, stale: true }
  return { sha }
}

async function readPullAuthorization(
  github: GitHubPort,
  repo: Repo,
  policy: AuthorizationPolicy,
  number: number,
  pr: PullRequest,
) {
  const authority = await readAuthorization({ github, repo, prNumber: number, policy })
  if (
    authority.scope.pullRequestId !== pr.id ||
    authority.scope.headSha !== pr.head.sha ||
    authority.scope.baseRef !== pr.base.ref
  )
    return null
  return authority
}

function reviewedTimestamp(value: unknown) {
  if (typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value)) {
    const time = Date.parse(value)
    if (Number.isFinite(time) && new Date(time).toISOString() === `${value.slice(0, -1)}.000Z`)
      return time
  }
  throw new Error('invalid review lifecycle timestamp')
}

async function reviewedLifecycleHold(github: GitHubPort, repo: Repo, authority: GateAuthorization) {
  if (!authority.allowed || authority.receipt.record.lane !== 'reviewed') return false
  const created = reviewedTimestamp(authority.createdAt)
  const scope = authority.scope
  const query = `query MergeGateReviewedHistory($owner: String!, $repo: String!, $number: Int!) {
    repository(owner: $owner, name: $repo) {
      fullDatabaseId
      pullRequest(number: $number) {
        fullDatabaseId number headRefOid
        timelineItems(last: 1, itemTypes: [REOPENED_EVENT, HEAD_REF_FORCE_PUSHED_EVENT, HEAD_REF_DELETED_EVENT, HEAD_REF_RESTORED_EVENT]) {
          nodes {
            ... on ReopenedEvent { createdAt }
            ... on HeadRefForcePushedEvent { createdAt }
            ... on HeadRefDeletedEvent { createdAt }
            ... on HeadRefRestoredEvent { createdAt }
          }
        }
      }
    }
  }`
  const response = await github.graphql(query, { ...repo, number: scope.pullRequest })
  const repository = response?.repository
  const pr = repository?.pullRequest
  const nodes = pr?.timelineItems?.nodes
  if (
    !(
      matchesId(repository?.fullDatabaseId, scope.repositoryId) &&
      matchesId(pr?.fullDatabaseId, scope.pullRequestId)
    ) ||
    pr?.number !== scope.pullRequest ||
    pr.headRefOid !== scope.headSha ||
    !Array.isArray(nodes) ||
    nodes.length > 1
  )
    throw new Error('invalid review lifecycle history')
  return nodes.length === 1 && reviewedTimestamp(nodes[0]?.createdAt) >= created
}

function hasReviewedHint(pr: PullSummary) {
  return pr.state === 'open' && !pr.merged && pr.labels?.some(({ name }) => name === 'reviewed')
}

function staleReviewedHint(authority: GateAuthorization, lifecycleHeld: boolean) {
  const record = authority.receipt?.record
  return (
    lifecycleHeld ||
    !authority.receipt ||
    authority.reason === 'withdrawn' ||
    (!!record &&
      (record.headSha !== authority.scope.headSha || record.baseRef !== authority.scope.baseRef))
  )
}

async function isStaleReviewed(
  github: GitHubPort,
  repo: Repo,
  policy: AuthorizationPolicy,
  number: number,
) {
  const { data: pr } = await github.rest.pulls.get({ ...repo, pull_number: number })
  if (!hasReviewedHint(pr)) return false
  const authority = await readPullAuthorization(github, repo, policy, number, pr)
  return (
    !!authority &&
    staleReviewedHint(authority, await reviewedLifecycleHold(github, repo, authority))
  )
}

async function assessQuality(
  github: GitHubPort,
  repo: Repo,
  gate: GateApi,
  number: number,
  core: Core,
  sha: string,
  pr: PullRequest,
) {
  const tag = `PR #${number}`
  const checkResult = await currentChecksResult(github, repo, sha, pr)
  if (!checkResult.checks) return { sha: null, reason: checkResult.reason }
  const others = checkResult.checks.filter((check) => check.name !== SELF_JOB)
  if (!others.length) return { sha: null, reason: 'no check runs on head (fail-closed)' }
  const has = (pattern: RegExp) => others.some((check) => pattern.test(check.name || ''))
  const secretPattern = /TruffleHog|Secret scan/i
  const ciPattern = /^(ci|validate-full|lint-typecheck-test)$/i
  const secret = has(secretPattern)
  const ci = has(ciPattern)
  if (!(secret && ci))
    return { sha: null, reason: `missing required checks (secret=${secret}, ci=${ci})` }
  const pending = others.filter((check) => check.status !== 'completed')
  if (pending.length)
    return { sha: null, reason: `pending ${pending.map((check) => check.name).join(', ')}` }
  const failed = others.filter((check) =>
    secretPattern.test(check.name || '') || ciPattern.test(check.name || '')
      ? check.conclusion !== 'success'
      : !PASSING.has(check.conclusion ?? ''),
  )
  if (failed.length)
    return {
      sha: null,
      reason: `failed ${failed.map((check) => `${check.name}=${check.conclusion}`).join(', ')}`,
    }
  const { data: combined } = await github.rest.repos.getCombinedStatusForRef({ ...repo, ref: sha })
  if (combined.total_count > 0 && combined.state !== 'success')
    return { sha: null, reason: `combined status = ${combined.state}` }
  const holds = await productHold(gate, { base: `refs/heads/${pr.base.ref}`, head: sha })
  if (holds.length) {
    core.notice(`${tag}: held by product workflows on ${sha} — ${holds.join('; ')}`, {
      title: 'Product workflows hold',
    })
    return { sha: null }
  }
  return { sha }
}

async function evaluateCandidate(
  github: GitHubPort,
  repo: Repo,
  gate: GateApi,
  number: number,
  core: Core,
  policy: AuthorizationPolicy,
  staleReviewed: number[],
) {
  const pr = await currentPull(github, repo, number)
  const result = await assessHead(pr, gate, number)
  const reviewed = hasReviewedHint(pr)
  const authority =
    result.sha || reviewed ? await readPullAuthorization(github, repo, policy, number, pr) : null
  const lifecycleHeld = authority !== null && (await reviewedLifecycleHold(github, repo, authority))
  if (reviewed && authority && staleReviewedHint(authority, lifecycleHeld))
    staleReviewed.push(number)
  if (lifecycleHeld) {
    core.info(`PR #${number}: authorization held (${REVIEW_LIFECYCLE_HOLD}) — skip.`)
    return null
  }
  if (!result.sha) {
    if (result.reason) core.info(`PR #${number}: ${result.reason} — skip.`)
    return null
  }
  if (!authority?.allowed) {
    core.info(`PR #${number}: authorization held (${authority?.reason || 'head changed'}) — skip.`)
    return null
  }
  const quality = await assessQuality(github, repo, gate, number, core, result.sha, pr)
  if (!quality.sha) {
    if (quality.reason) core.info(`PR #${number}: ${quality.reason} — skip.`)
    return null
  }
  core.info(`PR #${number}: authorization + checks green on ${result.sha} → queue merge.`)
  return { number, sha: result.sha, receipt: authority.receipt }
}

async function evaluate({
  github,
  repo,
  payload,
  core: log,
  policy,
}: {
  github: GitHubPort
  repo: Repo
  payload: EventPayload
  core: Core
  policy: AuthorizationPolicy
}) {
  const core = lineSafe(log)
  const unreadable: string[] = []
  const priority = eventPrs(payload)
  if (priority.rejected !== null) {
    core.warning(
      `workflow_dispatch pr=${JSON.stringify(priority.rejected)} is not a PR number — no PR prioritized; scanning eligible PRs.`,
    )
  }
  const candidates = new Set(priority.numbers.filter(Number.isSafeInteger))
  try {
    const open = await github.paginate(github.rest.pulls.list, {
      ...repo,
      state: 'open',
      per_page: 100,
    })
    for (const pr of open) if (!ineligible(pr) || hasReviewedHint(pr)) candidates.add(pr.number)
  } catch (error) {
    unreadable.push(OPEN_PR_LIST)
    core.error(`${OPEN_PR_LIST} unreadable — only the event's PRs are judged: ${errorText(error)}`)
  }
  const gate = fromGitHub(github, repo)
  const toMerge: Array<{ number: number; sha: string; receipt: { id: number; body: string } }> = []
  const staleReviewed: number[] = []
  for (const number of candidates) {
    try {
      const candidate = await evaluateCandidate(
        github,
        repo,
        gate,
        number,
        core,
        policy,
        staleReviewed,
      )
      if (candidate) toMerge.push(candidate)
    } catch (error) {
      unreadable.push(`PR #${number}`)
      core.error(`PR #${number}: held, merge gate unreadable: ${errorText(error)}`)
    }
  }
  if (!toMerge.length) core.info('No PRs ready to merge.')
  return { toMerge, unreadable, ...(staleReviewed.length ? { staleReviewed } : {}) }
}

async function currentLandingScope(
  github: GitHubPort,
  repo: Repo,
  gate: GateApi,
  record: AuthorizationRecord,
  authorId: number,
) {
  const { data: pr } = await github.rest.pulls.get({ ...repo, pull_number: record.pullRequest })
  if (
    ineligible(pr) ||
    pr.mergeable !== true ||
    pr.number !== record.pullRequest ||
    pr.id !== record.pullRequestId ||
    pr.user?.id !== authorId ||
    pr.head.sha !== record.headSha ||
    pr.base.ref !== record.baseRef
  )
    return false
  if (record.lane === 'reviewed') return true
  return (await gate.resolveCommit(`refs/heads/${record.baseRef}`)) === record.baseSha
}

async function landCandidate(
  github: GitHubPort,
  merger: MergerPort,
  repo: Repo,
  gate: GateApi,
  { number, sha, receipt }: { number: number; sha?: string; receipt?: AuthorizationReceipt },
  core: Core,
  policy: AuthorizationPolicy,
  { stale, stacked }: { stale: string[]; stacked: string[] },
) {
  const tag = `PR #${number}`
  const expectedSha = validSha(sha, `${tag} queued head`)
  const pr = await currentPull(github, repo, number)
  const result = await assessHead(pr, gate, number, expectedSha)
  if (!result.sha) {
    if (result.stale) {
      stale.push(`${tag} (evaluated ${sha})`)
      core.warning(`${tag}: head moved after evaluation of ${sha} — merge refused.`)
    } else if (result.reason) core.info(`${tag}: no longer green (${result.reason}) — skip.`)
    return
  }
  const quality = await assessQuality(github, repo, gate, number, core, result.sha, pr)
  if (!quality.sha) {
    if (quality.reason) core.info(`${tag}: no longer green (${quality.reason}) — skip.`)
    return
  }
  const authority = await readPullAuthorization(github, repo, policy, number, pr)
  if (
    !(authority?.allowed && receipt) ||
    authority.receipt.id !== receipt.id ||
    authority.receipt.body !== receipt.body
  ) {
    core.info(`${tag}: authorization changed — skip.`)
    return
  }
  if (await reviewedLifecycleHold(github, repo, authority)) {
    core.info(`${tag}: authorization held (${REVIEW_LIFECYCLE_HOLD}) — skip.`)
    return
  }
  const { record } = authority.receipt
  if (!(await currentLandingScope(github, repo, gate, record, authority.scope.authorId))) {
    core.warning(`${tag}: landing scope changed after authorization — merge refused.`)
    return
  }
  if (await mergeUnlessStacked(github, merger, repo, pr, result.sha, core, stacked))
    core.notice(
      `${tag}: merged ${result.sha} (merge commit) — authorization + checks green (kit-ci).`,
    )
}

/**
 * Merges the PR pinned to `sha`, or holds it when GitHub tracks it in a stack. The hold never
 * unstacks, retargets or merges asynchronously: the operator dissolves the stack. Any other merge
 * error, including 409, propagates unchanged.
 */
async function mergeUnlessStacked(
  github: GitHubPort,
  merger: MergerPort,
  repo: Repo,
  pr: PullRequest,
  sha: string,
  core: Core,
  stacked: string[],
) {
  if (!pr.stack) {
    try {
      // GitHub checks the head on write. The target read is not atomic with the merge.
      await merger.rest.pulls.merge({ ...repo, pull_number: pr.number, merge_method: 'merge', sha })
      return true
    } catch (error) {
      if (httpStatus(error) === 409 || !STACKED_REFUSAL.test(errorText(error))) throw error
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

async function land({
  github,
  merger,
  repo,
  queue,
  core: log,
  policy,
}: {
  github: GitHubPort
  merger: MergerPort
  repo: Repo
  queue: Array<{ number: number; sha?: string; receipt?: AuthorizationReceipt }>
  core: Core
  policy: AuthorizationPolicy
}) {
  const core = lineSafe(log)
  const gate = fromGitHub(github, repo)
  const stale: string[] = []
  const stacked: string[] = []
  const unreadable: string[] = []
  for (const candidate of queue) {
    const { number, sha } = candidate
    const tag = `PR #${number}`
    try {
      await landCandidate(github, merger, repo, gate, candidate, core, policy, { stale, stacked })
    } catch (error) {
      if (httpStatus(error) === 409) {
        stale.push(`${tag} (evaluated ${sha})`)
        core.warning(`${tag}: head moved after evaluation of ${sha} — merge refused (409).`)
      } else {
        unreadable.push(tag)
        core.error(`${tag}: held, fresh merge gate unreadable: ${errorText(error)}`)
      }
    }
  }
  return { stale, stacked, unreadable }
}

export { evaluate, isStaleReviewed, land, productHold }
