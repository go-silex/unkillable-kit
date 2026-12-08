export function toolingShardCount(role: 'kit' | 'product'): number {
  return role === 'kit' ? 3 : 4
}
