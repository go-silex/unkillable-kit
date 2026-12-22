export type ToolingScope = 'full' | 'product-compat'

export function allowedToolingScopes(role: 'kit' | 'product'): readonly ToolingScope[] {
  return role === 'kit' ? ['full'] : ['full', 'product-compat']
}

export function toolingShardCount(role: 'kit' | 'product', scope: ToolingScope = 'full'): number {
  if (role === 'kit') {
    if (scope !== 'full') throw new Error('Kit mode only supports full tooling scope')
    return 3
  }
  return scope === 'product-compat' ? 2 : 4
}
