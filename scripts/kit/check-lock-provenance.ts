import { resolve } from 'node:path'
import { parseJsoncStrict } from './lib/jsonc-strict'
import { parseAll } from './lock-provenance/base'
import { checkGraph } from './lock-provenance/graph'
import { type Dict, names, parseJson, readText, record } from './lock-provenance/input'
import { checkTreeSettings, lockPolicy } from './lock-provenance/policy'
import { checkRegistry } from './lock-provenance/registry'

/**
 * Offline root lock policy: check lock v1/v2 shape, package sources, install settings,
 * explicit lifecycle trust, dependency resolution and workspace reachability.
 * Kit policy is required; optional Product policy only adds exceptions. In
 * `sources`, pin the exact `id`, `url` and `integrity` strings; use `""` for an
 * absent URL slot or hash. `scopes` maps npm scopes to registry URLs, and
 * `trustedDependencies` lists package names allowed to run lifecycle scripts.
 * This does not attest registry metadata, tarball bytes or release age, or guard
 * installations launched before the Root gate.
 */
export function lockProvenanceRefusal(root: string): string | undefined {
  try {
    const policy = lockPolicy(root)
    checkTreeSettings(root, policy)
    let manifest: Dict
    try {
      manifest = record(parseJson(readText(root, 'package.json')), 'package.json')
    } catch (error) {
      throw new Error(`package.json cannot be read; fix the manifest (${String(error)})`)
    }
    let lock: Dict
    try {
      lock = record(parseJsoncStrict(readText(root, 'bun.lock')), 'bun.lock')
    } catch (error) {
      throw new Error(`bun.lock cannot be read; regenerate bun.lock (${String(error)})`)
    }
    for (const [file, value] of [
      ['package.json', manifest.trustedDependencies],
      ['bun.lock', Object.hasOwn(lock, 'trustedDependencies') ? lock.trustedDependencies : []],
    ] as const) {
      for (const name of names(value, `${file} trustedDependencies`, 'set an explicit array')) {
        if (!policy.trusted.has(name)) {
          throw new Error(
            `${file} trustedDependencies: ${name} is not listed; remove it or list it in ${policy.repairFile}`,
          )
        }
      }
    }
    checkGraph(lock, policy)
  } catch (error) {
    return `lock-provenance: ${error instanceof Error ? error.message : String(error)}`
  }
}

if (import.meta.main) {
  try {
    const all = parseAll(process.argv.slice(2))
    const root = resolve(process.env.LOCK_PROVENANCE_ROOT ?? resolve(import.meta.dirname, '../..'))
    const refusal = lockProvenanceRefusal(root)
    if (refusal) {
      console.error(refusal)
      process.exitCode = 1
    } else {
      const { base, checked, requests } = await checkRegistry(root, all)
      console.log(
        `lock-provenance: passed (base: ${base}; ${checked} rows checked; ${requests} registry requests)`,
      )
    }
  } catch (error) {
    console.error(`lock-provenance: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
