// Print or apply a voluntary identity migration. See README.md beside this file.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { applyIdentityMigration, planIdentityRestore, restoreIdentity } from './apply.ts'
import type { Choice } from './model.ts'
import { type MigrationInput, type MigrationPlan, planIdentityMigration } from './plan.ts'
import { generatedDir } from './record.ts'

const usage = `Usage:
  identity:migrate migrate <app> [--document <DESIGN.md>] [--decisions <json>] [--plan <id>]
  identity:migrate restore <app> [--plan <id>]
Without --plan, the command prints its proposal and writes nothing.`

function changedLines({ path, before, after }: MigrationPlan['edits'][number]): string[] {
  const old = before.split('\n')
  const next = after.split('\n')
  const lines: string[] = [`edit ${path}`]
  let index = 0
  // Edits only remove, replace or insert whole lines, so a forward scan is enough.
  for (const line of old) {
    const found = next.indexOf(line, index)
    if (found === -1) lines.push(`  - ${line}`)
    else {
      for (const added of next.slice(index, found)) lines.push(`  + ${added}`)
      index = found + 1
    }
  }
  for (const added of next.slice(index)) lines.push(`  + ${added}`)
  return lines
}

function report(plan: MigrationPlan): string {
  const notices = plan.notices.map((notice) => `notice ${notice}`)
  if (plan.kind === 'unchanged')
    return `${['unchanged; already migrated', ...notices, `plan ${plan.id}`].join('\n')}\n`
  const lines = plan.items.flatMap(({ id, line, source, properties, choices, choice, reason }) => [
    `${choice ?? 'DECIDE'} ${id} (line ${line})`,
    `  ${source}${properties.length ? ` -> ${properties.join(', ')}` : ''}`,
    ...(reason ? [`  ${reason}; choices: ${choices.join(', ')}`] : []),
  ])
  const { identity } = plan
  if (identity) {
    const chosen = Object.entries(identity.provenance).filter(([, source]) => source !== 'neutral')
    lines.push(...chosen.map(([path, source]) => `identity ${path} (${source})`))
  }
  lines.push(
    ...notices,
    ...plan.edits.flatMap(changedLines),
    ...Object.keys(plan.generated).map((name) => `create ${generatedDir}/${name}`),
    ...plan.conflicts.map((conflict) => `CONFLICT ${conflict}`),
    `plan ${plan.id}`,
  )
  return `${lines.join('\n')}\n`
}

function readDecisions(path: string): Record<string, Choice> {
  const value: unknown = JSON.parse(readFileSync(path, 'utf8'))
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error(`${path}: expected an object of item IDs and choices`)
  return value as Record<string, Choice>
}

function migrate(checkout: string, app: string, options: Record<string, string | undefined>) {
  const input: MigrationInput = { checkout, app }
  if (options.document) input.target = { document: resolve(options.document) }
  if (options.decisions) input.decisions = readDecisions(options.decisions)
  process.stdout.write(report(planIdentityMigration(input)))
  if (!options.plan) return
  const { kind } = applyIdentityMigration({ ...input, plan: options.plan })
  console.log(kind === 'unchanged' ? 'nothing to change' : 'migrated')
}

function restore(checkout: string, app: string, plan: string | undefined) {
  const proposal = planIdentityRestore(checkout, app)
  for (const path of proposal.files) console.log(`restore ${path}`)
  console.log(
    proposal.keepsGenerated
      ? `keep ${generatedDir}: other files of the App changed since the migration and may use it; delete it yourself once no file does`
      : `remove ${generatedDir}`,
  )
  for (const conflict of proposal.conflicts) console.log(`CONFLICT ${conflict}`)
  console.log(`plan ${proposal.id}`)
  if (!plan) return
  restoreIdentity({ checkout, app, plan })
  console.log('restored')
}

function main(args: string[]) {
  const option = { type: 'string' } as const
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { document: option, decisions: option, plan: option },
  })
  const [command, app, ...extra] = positionals
  const checkout = resolve(import.meta.dirname, '../../..')
  if (!app || extra.length) throw new Error(usage)
  if (command === 'migrate') return migrate(checkout, app, values)
  if (command !== 'restore' || values.document || values.decisions) throw new Error(usage)
  restore(checkout, app, values.plan)
}

try {
  main(process.argv.slice(2))
} catch (error) {
  console.error((error as Error).message)
  process.exitCode = 1
}
