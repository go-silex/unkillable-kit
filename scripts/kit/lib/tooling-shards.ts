export type ToolingScope = 'full' | 'product-contract' | 'product-compat'

/** Scopes hosted CI may plan. A Product plans `full` only outside its CI (local, outer proof). */
export function allowedToolingScopes(role: 'kit' | 'product'): readonly ToolingScope[] {
  return role === 'kit' ? ['full'] : ['product-contract', 'product-compat']
}

export function toolingShardCount(role: 'kit' | 'product', scope: ToolingScope = 'full'): number {
  if (role === 'kit') {
    if (scope !== 'full') throw new Error('Kit mode only supports full tooling scope')
    return 3
  }
  return scope === 'full' ? 4 : 2
}
