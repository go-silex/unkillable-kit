// Rounded median test:coverage seconds from 6–10 hosted runs on a Product consumer's
// 2-vCPU runners (2026-11-30), with a 1 s minimum. Re-measure when a workspace changes cost;
// CI logs carry one root-gate:task record per workspace.
const coverageSeconds: ReadonlyMap<string, number> = new Map([
  ['apps/example-web', 85],
  ['packages/auth', 47],
  ['packages/ui', 36],
  ['packages/flows', 14],
  ['apps/starter-api', 13],
  ['packages/changelog', 12],
  ['packages/notifications', 8],
  ['packages/db', 7],
  ['packages/mcp', 6],
  ['apps/mcp-example', 4],
  ['packages/tasks', 3],
  ['apps/starter-web', 3],
  ['packages/core', 2],
  ['packages/email', 2],
  ['packages/comments', 2],
  ['packages/i18n', 1],
  ['packages/storage', 1],
  ['packages/api-client', 1],
  ['packages/types', 1],
])

export function packCoverage(workspaces: string[], productApps: string[]) {
  const product = new Set(productApps)
  const dedicated: { id: string; workspaces: string[] }[] = []
  const kit: { workspace: string; seconds: number; bin: number }[] = []
  let total = 0
  for (const workspace of workspaces) {
    if (product.has(workspace)) {
      dedicated.push({ id: workspace.replace('/', '__'), workspaces: [workspace] })
    } else {
      const seconds = coverageSeconds.get(workspace) ?? 10
      kit.push({ workspace, seconds, bin: 0 })
      total += seconds
    }
  }
  if (kit.length === 0) return dedicated

  const count = Math.min(kit.length, Math.max(1, Math.ceil(total / 90)))
  const loads = Array<number>(count).fill(0)
  // Stable sorting breaks equal-weight ties in bar order; a strict comparison keeps the first bin.
  for (const entry of kit.slice().sort((a, b) => b.seconds - a.seconds)) {
    let lightest = 0
    for (let bin = 1; bin < count; bin++) if (loads[bin] < loads[lightest]) lightest = bin
    entry.bin = lightest
    loads[lightest] += entry.seconds
  }

  const groups = loads.map((_, bin) => ({ id: `coverage-${bin + 1}`, workspaces: [] as string[] }))
  for (const { workspace, bin } of kit) groups[bin].workspaces.push(workspace)
  return groups.concat(dedicated)
}
