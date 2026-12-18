/** Highest-id run of one workflow path; the first of equal ids wins and a missing id ranks as 0.
Callers keep their own event, branch, SHA, status, and job policy. */
function selectLatestRun<R extends { id?: number; path?: string }>(
  runs: readonly R[],
  path: string,
): R | undefined {
  let latest: R | undefined
  for (const run of runs) {
    if (run.path === path && (latest === undefined || (run.id ?? 0) > (latest.id ?? 0)))
      latest = run
  }
  return latest
}

type Run = {
  id: number
  path: string
  head_sha: string
  status: string | null
  conclusion: string | null
  run_attempt?: number
}

type WorkflowEvidence = {
  listJobs: (
    runId: number,
    attempt: number,
  ) => Promise<Array<{ name: string; status: string; conclusion: string | null }>>
  getWorkflowRun: (id: number) => Promise<Run>
}

async function workflowHolds(
  api: WorkflowEvidence,
  path: string,
  head: string,
  runs: Run[],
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

async function assessDeclaredWorkflows(
  api: WorkflowEvidence & { listWorkflowRuns: (sha: string) => Promise<Run[]> },
  head: string,
  paths: string[],
): Promise<string[]> {
  const runs = await api.listWorkflowRuns(head)
  const holds: string[] = []
  for (const path of paths) holds.push(...(await workflowHolds(api, path, head, runs)))
  return holds
}

export { assessDeclaredWorkflows, selectLatestRun }
