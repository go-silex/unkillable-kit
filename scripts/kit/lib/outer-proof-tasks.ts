// Wait for every shard before returning or throwing: a sibling must not outlive proof cleanup.
export async function runPairedProofs<T>(
  shards: readonly T[],
  run: (shard: T) => Promise<boolean>,
  parallel = true,
) {
  if (!parallel) {
    let ok = true
    for (const shard of shards) if (!(await run(shard))) ok = false
    return ok
  }
  const results = await Promise.allSettled(shards.map(run))
  for (const result of results) if (result.status === 'rejected') throw result.reason
  return results.every((result) => result.status === 'fulfilled' && result.value)
}
