// Medians of the per-workspace root-gate:task records of 14 Kit main CI runs with the full bar
// (2026-12-14–15), on public-repository runners, with a 1 s minimum. Re-measure from those
// records when a suite changes cost. MCP (4.80 s) and production-alerts (8.63 s) use the
// 14 full Kit runs from 2026-12-25–27 listed in root-gate-tooling.ts.
const coverageSeconds: ReadonlyMap<string, number> = new Map([
  ['apps/example-api', 68],
  ['apps/example-web', 56],
  ['packages/auth', 35],
  ['packages/ui', 19],
  ['packages/slack', 9],
  ['packages/production-alerts', 9],
  ['apps/starter-api', 9],
  ['packages/flows', 6],
  ['packages/changelog', 5],
  ['packages/mcp', 5],
  ['packages/notifications', 5],
  ['apps/starter-web-shell', 4],
  ['packages/instructions', 4],
  ['apps/mcp-example', 3],
  ['packages/otel', 3],
  ['packages/db', 2],
  ['apps/example-alerts', 2],
  ['packages/tasks', 2],
  ['packages/core', 1],
  ['apps/starter-web', 1],
  ['packages/comments', 1],
  ['packages/email', 1],
  ['packages/i18n', 1],
  ['packages/infer', 1],
  ['packages/forge', 1],
  ['packages/health', 1],
  ['packages/observability', 1],
  ['packages/storage', 1],
  ['packages/api-client', 1],
  ['packages/types', 1],
])

export function packCoverage(workspaces: string[], productApps: string[], hostedKit = false) {
  if (workspaces.length === 0) return []
  const product = new Set(productApps)
  let total = 0
  const entries = workspaces.map((workspace) => {
    const seconds = coverageSeconds.get(workspace) ?? (product.has(workspace) ? 30 : 10)
    total += seconds
    return { workspace, seconds, bin: 0 }
  })

  // Only hosted Kit packing changes. Standalone discovery needs no tree identity.
  const budget = hostedKit ? 75 : 90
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
