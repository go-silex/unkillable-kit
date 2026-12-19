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
 * Runs on eligible hosted Product pull requests whose diff touches only eligible D4
 * Product-owned non-manifest paths (never lock, Dependabot, coverage/lock config, App
 * manifests, `.gitattributes`/`.gitmodules`, or root tool configs). Keeps all root
 * tool-config checks (`biome.json`, `knip.ts`, `turbo.jsonc`), live gallery previews
 * (`test:gallery`), live preflight tests (`test:ci-preflight`), every
 * `gate.assertLaunch` / `assertYamlDependency` live-checkout suite (`test:stack-contract`,
 * `test:doc-hygiene`, `test:bun-version`), live lock/build/hook guards, and all Better
 * Auth probes mandated by ADR-0027 § Supporting rules / ADR-0025 D4.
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
  'test:stack-contract',
  'test:doc-hygiene',
  'test:bun-version',
  'test:ci-preflight',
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
