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

export { selectLatestRun }
