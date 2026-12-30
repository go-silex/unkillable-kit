import { type TreeRole, toolingShardCount } from './lib/tooling-shards.ts'
import { type ProbeSelection, resolveProductContract } from './root-gate-product-contract'
import { toolingShardTasks } from './root-gate-tooling'

/**
 * Kit and legacy entry for `validate:tooling`. Kit mode keeps the whole recipe. A Product event
 * delegates to `resolveProductContract`; `{ scope: 'full' }` is a local run, the outer proof, or
 * an event `ci.yml` does not declare, and falls back to the caller's recipe.
 */
export function resolveToolingScope(root: string, role: TreeRole, fullTasks: string[]) {
  const selected =
    role === 'product'
      ? resolveProductContract(root)
      : { scope: 'full' as const, reason: 'Kit mode' }
  const plan: ProbeSelection =
    selected.scope === 'full'
      ? { ...selected, tasks: fullTasks, count: toolingShardCount(role) }
      : selected
  return { ...plan, batches: toolingShardTasks(plan.tasks, undefined, undefined, plan.count) }
}
