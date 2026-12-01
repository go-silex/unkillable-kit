const limit = 20

type CoveragePartition = { indices: readonly number[] }

// The plan step only runs for non-draft runs. Count runner jobs, not reusable workflow calls.
export function countCiJobs(
  event: string,
  groups: readonly unknown[],
  parts: readonly CoveragePartition[],
  toolingSelected: boolean,
  toolingMatrix: readonly unknown[],
) {
  const jobs = {
    'coverage-plan': 1,
    quality: 1,
    coverage: groups.length,
    'coverage-partitions': parts.reduce((sum, { indices }) => sum + indices.length + 1, 0),
    tooling: event !== 'pull_request' || toolingSelected ? toolingMatrix.length : 0,
    ci: 1,
  }
  return { jobs, total: Object.values(jobs).reduce((sum, count) => sum + count, 0) }
}

if (import.meta.main) {
  const [event, groups, parts, selection, matrix] = process.argv.slice(2)
  const { jobs, total } = countCiJobs(
    event,
    JSON.parse(groups),
    JSON.parse(parts),
    selection === 'true',
    JSON.parse(matrix),
  )
  if (total <= limit) {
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
