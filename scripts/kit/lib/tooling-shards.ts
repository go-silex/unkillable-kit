export type TreeRole = 'kit' | 'product'
export type ToolingScope = 'full' | 'product-contract' | 'product-compat'

/** Scopes hosted CI may plan. A Product plans `full` only outside its CI (local, outer proof). */
export function allowedToolingScopes(role: TreeRole): readonly ToolingScope[] {
  return role === 'kit' ? ['full'] : ['product-contract', 'product-compat']
}

export function toolingShardCount(role: TreeRole, scope: ToolingScope = 'full'): number {
  if (role === 'kit' && scope !== 'full')
    throw new Error('Kit mode only supports full tooling scope')
  return scope === 'full' ? 4 : 2
}
