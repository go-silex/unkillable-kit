export type ToolingScope = 'full' | 'product-compat'

/**
 * Root tool configuration files whose live self-tests are all included in
 * `productCompatToolingTasks` and read by no Kit-contract self-test outside that list.
 */
export const productCompatToolConfigFiles: readonly string[] = [
  'biome.json',
  'knip.ts',
  'turbo.jsonc',
]

/**
 * Product-compatibility subset of `validate:tooling` (ADR-0024 D5).
 * Runs on eligible hosted Product pull requests whose diff leaves live lock, Dependabot,
 * coverage config, and App manifest inputs unchanged. Keeps all root tool-config checks
 * (`biome.json`, `knip.ts`, `turbo.jsonc`), live gallery preview checks (`test:gallery`),
 * live lock/build/hook guards, and all Better Auth probes mandated by
 * ADR-0027 § Supporting rules / ADR-0025 D4.
 */
export const productCompatToolingTasks: readonly string[] = [
  'test:root-gate-better-auth:enrollment',
  'test:root-gate-better-auth:cookies',
  'test:root-gate-better-auth:issuers',
  'test:root-gate-better-auth:inputs',
  'test:root-gate-better-auth:resolution',
  'test:lock-ranges',
  'test:lock-provenance',
  'test:typecheck-gate',
  'test:vitest-cache',
  'test:knip-config',
  'test:cf-builds',
  'test:lefthook-deletes',
  'test:falsify',
  'test:biome-strict',
  'test:deps-guard',
  'test:release-age-excludes',
  'test:gallery',
]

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
