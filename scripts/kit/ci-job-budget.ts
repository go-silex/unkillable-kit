const limit = 20

type CoveragePartition = { indices: readonly number[] }

// The plan step only runs for non-draft runs. Count runner jobs, not reusable workflow calls.
export function countCiJobs(
  event: string,
  groups: readonly unknown[],
  parts: readonly CoveragePartition[],
  toolingSelected: boolean,
  toolingMatrix: readonly unknown[],
  role = 'kit',
  ref = '',
) {
  const lightPush =
    role === 'product' &&
    event === 'push' &&
    (ref === 'refs/heads/main' || ref === 'refs/heads/staging')
  const jobs = {
    'coverage-plan': 1,
    quality: 1,
    coverage: lightPush ? 0 : groups.length,
    'coverage-partitions': lightPush
      ? 0
      : parts.reduce((sum, { indices }) => sum + indices.length + 1, 0),
    tooling: !lightPush && (event !== 'pull_request' || toolingSelected) ? toolingMatrix.length : 0,
    ci: 1,
  }
  return { jobs, total: Object.values(jobs).reduce((sum, count) => sum + count, 0) }
}

if (import.meta.main) {
  // The plans arrive on stdin: a large plan must reach the count, not exceed the argument limit.
  const [event, selection, role, ref] = process.argv.slice(2)
  const { groups, parts, matrix } = await Bun.stdin.json()
  const { jobs, total } = countCiJobs(event, groups, parts, selection === 'true', matrix, role, ref)
  if (role === 'product' || total <= limit) {
    console.log(`CI job budget: ${total} jobs`)
  } else {
    const breakdown = Object.entries(jobs)
      .map(([job, count]) => `${job}=${count}`)
      .join(', ')
    console.error(
      `Kit CI would schedule ${total} jobs, exceeding the GitHub Free limit of ${limit} (${breakdown}); see go-silex/unkillable-kit#401.`,
    )
    process.exitCode = 1
  }
}
