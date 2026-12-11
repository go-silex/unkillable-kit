export type Zones = {
  kit_origin_allowlist: string[]
  protected_prefixes: string[]
  protected_files: string[]
}

export type ProtectedOverlap = { path: string; overlap: string }

export function productDestinations(name: string, web: boolean, mcp: boolean) {
  const appPaths = [
    `apps/${name}-api`,
    ...(web ? [`apps/${name}-web`] : []),
    ...(mcp ? [`apps/${name}-mcp`] : []),
  ]
  const newPaths = [
    ...appPaths,
    'config/product/inheritance.json',
    'scripts/product/validate.sh',
    '.github/workflows/product-ci.yml',
    'config/product/deploy-gate.json',
    'docs/product/AGENTS.md',
    'config/product/coverage-order.txt',
  ]
  return { appPaths, newPaths, protectedPaths: [...newPaths, '.dev/stack.yml', 'bun.lock'] }
}

export function findProtectedOverlap(zones: Zones, paths: string[]): ProtectedOverlap | undefined {
  const roots = [...zones.protected_prefixes, ...zones.protected_files].map((path) =>
    path.replace(/\/+$/, ''),
  )
  for (const path of paths) {
    const overlap = roots.find(
      (zone) => path === zone || path.startsWith(`${zone}/`) || zone.startsWith(`${path}/`),
    )
    if (overlap !== undefined) return { path, overlap }
  }
}
