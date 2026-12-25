// Preview or apply a voluntary identity migration. See README.md beside this file.
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { writeGallery } from '../gallery/output.ts'
import { applyIdentityMigration, planIdentityRestore, restoreIdentity } from './apply.ts'
import type { Choice } from './model.ts'
import { inspectMigration, type MigrationInput, type MigrationPlan } from './plan.ts'
import { migrationPreview } from './preview.ts'
import { generatedDir } from './record.ts'

const usage = `Usage:
  identity:migrate migrate <app> [--document <DESIGN.md>] [--decisions <json>] [--preview <html>] [--plan <id>]
  identity:migrate restore <app> [--plan <id>]
Without --plan, the command prints its proposal and changes nothing in the App.`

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

/** Resolve through links: a preview written into the App would change what was reviewed. */
function previewFile(path: string, appDir: string): string {
  let parent = resolve(path)
  const missing: string[] = []
  while (!existsSync(parent)) {
    missing.unshift(basename(parent))
    parent = dirname(parent)
  }
  const file = join(realpathSync(parent), ...missing)
  const from = relative(appDir, file)
  if (!isAbsolute(from) && from.split(sep)[0] !== '..')
    throw new Error('--preview must be outside the App')
  return file
}

async function migrate(checkout: string, app: string, options: Record<string, string | undefined>) {
  const input: MigrationInput = { checkout, app }
  if (options.document) input.target = { document: resolve(options.document) }
  if (options.decisions) input.decisions = readDecisions(options.decisions)
  const inspected = inspectMigration(input)
  process.stdout.write(report(inspected.plan))
  if (options.preview && inspected.plan.kind === 'migrate') {
    const { page, notices } = await migrationPreview(inspected)
    for (const notice of notices) console.log(`notice preview: ${notice}`)
    // Resolved after the compilation, which takes time: the page is written where this looked.
    const file = previewFile(options.preview, inspected.app.dir)
    writeGallery(file, page)
    console.log(`preview ${pathToFileURL(file).href}`)
  }
  if (!options.plan) return
  const { kind } = applyIdentityMigration({ ...input, plan: options.plan })
  console.log(kind === 'unchanged' ? 'nothing to change' : 'migrated')
}

function restore(checkout: string, app: string, plan: string | undefined) {
  const preview = planIdentityRestore(checkout, app)
  for (const path of preview.files) console.log(`restore ${path}`)
  console.log(`remove ${generatedDir}`)
  for (const conflict of preview.conflicts) console.log(`CONFLICT ${conflict}`)
  console.log(`plan ${preview.id}`)
  if (!plan) return
  restoreIdentity({ checkout, app, plan })
  console.log('restored')
}

async function main(args: string[]) {
  const option = { type: 'string' } as const
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { document: option, decisions: option, preview: option, plan: option },
  })
  const [command, app, ...extra] = positionals
  const checkout = resolve(import.meta.dirname, '../../..')
  if (!app || extra.length) throw new Error(usage)
  if (command === 'migrate') return migrate(checkout, app, values)
  if (command !== 'restore' || values.document || values.decisions || values.preview)
    throw new Error(usage)
  restore(checkout, app, values.plan)
}

try {
  await main(process.argv.slice(2))
} catch (error) {
  console.error((error as Error).message)
  process.exitCode = 1
}
