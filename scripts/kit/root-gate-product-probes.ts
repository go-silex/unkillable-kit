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
 * Live Product probes: every `validate:tooling` recipe must run them, and `root-gate.ts` refuses
 * one that does not. They are also the whole `product-compat` scope (ADR-0024 D5), which runs on
 * eligible hosted Product pull requests whose diff touches only eligible D4 Product-owned
 * non-manifest paths (never lock, Dependabot, coverage/lock config, App manifests,
 * `.gitattributes`/`.gitmodules`, or root tool configs). Keeps all root tool-config checks
 * (`biome.json`, `knip.ts`, `turbo.jsonc`), live gallery previews (`test:gallery`), live
 * preflight tests (`test:ci-preflight`), every `gate.assertLaunch` / `assertYamlDependency`
 * live-checkout suite (`test:stack-contract`, `test:doc-hygiene`, `test:bun-version`), live
 * lock/build/hook guards, and all Better Auth probes mandated by ADR-0027 § Supporting rules /
 * ADR-0025 D4.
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

/**
 * Whole hosted Product recipe outside `product-compat` (ADR-0024 D5): the live probes plus the two
 * delivery suites that ADR-0034 D4 keeps on Products while D1 holds the merge gate there. The
 * other `validate:tooling` suites test Kit code and run in Kit CI.
 */
export const productContractToolingTasks: readonly string[] = [
  ...productCompatToolingTasks,
  'test:merge-gate',
  'test:dependabot-alert-slack',
]

/**
 * What a Product pre-push runs when the tooling lane is selected (ADR-0034 D4): the Product
 * contract plus the suites of the optional release and deployment capabilities. Hosted Product CI
 * leaves these to the Product's own validation script; the hook keeps them, because a Product
 * without that script has no other run of them.
 */
export const productPushToolingTasks: readonly string[] = [
  ...productContractToolingTasks,
  'test:release-prepare',
  'test:promote-deploy',
  'test:pin-staging',
  'test:deploy-verify',
  'test:production-alerts',
]
