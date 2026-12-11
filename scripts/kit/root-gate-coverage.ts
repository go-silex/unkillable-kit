// Kit main CI medians (2026-12-09–10), with a 1 s minimum. The example-api estimate
// allows headroom over the four-core CI-mode coverage measurement at partition retirement.
// Re-measure from per-workspace root-gate:task records when a suite changes cost.
const coverageSeconds: ReadonlyMap<string, number> = new Map([
  ['apps/example-web', 39],
  ['apps/example-api', 32],
  ['packages/auth', 26],
  ['packages/ui', 15],
  ['packages/mcp', 13],
  ['packages/slack', 9],
  ['apps/starter-api', 7],
  ['packages/flows', 4],
  ['packages/changelog', 4],
  ['packages/notifications', 4],
  ['packages/db', 4],
  ['apps/example-alerts', 2],
  ['apps/mcp-example', 2],
  ['packages/core', 2],
  ['apps/starter-web', 1],
  ['packages/comments', 1],
  ['packages/email', 1],
  ['packages/i18n', 1],
  ['packages/infer', 1],
  ['packages/otel', 2],
  ['packages/production-alerts', 1],
  ['packages/tasks', 1],
  ['packages/storage', 1],
  ['packages/api-client', 1],
  ['packages/types', 1],
])

export function packCoverage(workspaces: string[], productApps: string[]) {
  if (workspaces.length === 0) return []
  const product = new Set(productApps)
  let total = 0
  const entries = workspaces.map((workspace) => {
    const seconds = coverageSeconds.get(workspace) ?? (product.has(workspace) ? 30 : 10)
    total += seconds
    return { workspace, seconds, bin: 0 }
  })

  const budget = 90
  const count = Math.min(entries.length, Math.ceil(total / budget))
  const loads = Array<number>(count).fill(0)
  // Stable sorting breaks equal-weight ties in bar order; a strict comparison keeps the first bin.
  for (const entry of entries.slice().sort((a, b) => b.seconds - a.seconds)) {
    let lightest = 0
    for (let bin = 1; bin < loads.length; bin++) if (loads[bin] < loads[lightest]) lightest = bin
    if (loads[lightest] > 0 && loads[lightest] + entry.seconds > budget) {
      lightest = loads.length
      loads.push(0)
    }
    entry.bin = lightest
    loads[lightest] += entry.seconds
  }

  const groups = loads.map((_, bin) => ({ id: `coverage-${bin + 1}`, workspaces: [] as string[] }))
  for (const { workspace, bin } of entries) groups[bin].workspaces.push(workspace)
  return groups
}
