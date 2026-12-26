import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { publishSkinBundle } from '../skin/skin-publish.ts'
import { sha256 } from '../skin/skin-tree.ts'
import { openApp } from './app-files.ts'
import {
  type InspectedMigration,
  inspectMigration,
  type MigrationInput,
  type MigrationPlan,
} from './plan.ts'
import {
  currentFile,
  editedSince,
  generatedDir,
  type MigrationRecord,
  manualCleanup,
  readRecord,
  recordName,
  recordText,
  refuseLeftovers,
  sealRecord,
} from './record.ts'
import {
  type BeforeStep,
  RetainedEdit,
  type ReusedSource,
  refusePrivateSources,
  replaceFile,
  requireLosslessReplace,
  withScratch,
} from './replace.ts'

function recordFor({ plan, app, request, source }: InspectedMigration): MigrationRecord {
  return sealRecord({
    schemaVersion: 1,
    request,
    ...(source === undefined ? {} : { source: source.path }),
    generated: Object.fromEntries(
      Object.entries(plan.generated).map(([name, content]) => [name, sha256(content)]),
    ),
    edits: plan.edits.map(({ path, after }) => {
      const { bytes, hash, mode } = app.files.get(path)!
      return { path, mode, before: hash, after: sha256(after), original: bytes.toString('base64') }
    }),
  })
}

/** Put back each file that is not original yet. A newer edit stops it, intact. */
function putBack(
  dir: string,
  scratch: string,
  edits: MigrationRecord['edits'],
  beforeStep?: BeforeStep,
) {
  for (const { path, mode, before, after, original } of edits) {
    if (currentFile(dir, path)?.hash === before) continue
    const content = Buffer.from(original, 'base64')
    replaceFile(dir, scratch, { path, mode, from: after, content }, beforeStep)
  }
}

/**
 * Put back what this run replaced, then report why it stopped. Never touches the file that stopped
 * it, nor the generated directory: any file may have come to use it, in a way only the App knows.
 */
function undo(
  dir: string,
  scratch: string,
  done: MigrationRecord['edits'],
  cause: Error,
  beforeStep?: BeforeStep,
): never {
  let blocked = cause instanceof RetainedEdit ? cause : undefined
  try {
    if (!blocked) putBack(dir, scratch, done, beforeStep)
  } catch (error) {
    blocked = error as Error
  }
  if (!blocked)
    throw new Error(
      `${cause.message}\nThis run put back every file it had replaced. ${generatedDir} remains; ${manualCleanup}.`,
      { cause },
    )
  throw new Error(
    `Identity migration: stopped part-way without discarding any edit. ${blocked.message}\nThe originals are in ${generatedDir}/${recordName}; run restore to see what remains.`,
    { cause },
  )
}

/** The files that give values to the generated ones. An adopted or local place gives none. */
function reusedSources({ plan, app, source }: InspectedMigration): ReusedSource[] {
  const kept = plan.items.filter(({ choice, value }) => choice === 'keep' && value !== undefined)
  return [
    ...[...new Set(kept.map(({ path }) => path))].map((path) => ({
      path: `${app.name}/${path}`,
      hash: app.files.get(path)!.hash,
    })),
    ...(source ? [source] : []),
  ]
}

/**
 * Apply the reviewed plan. The generated directory, which holds the originals, is published
 * first and is inert until a file imports it, so every later state can be restored.
 */
export function applyIdentityMigration(
  input: MigrationInput & { plan: string; beforeStep?: BeforeStep },
): MigrationPlan {
  const approved = (scratch?: string) => {
    const result = inspectMigration(input, scratch)
    if (result.plan.id !== input.plan)
      throw new Error('Identity migration: the App or request changed; plan again')
    return result
  }
  const reviewed = approved()
  const { plan, app } = reviewed
  if (plan.kind === 'unchanged') return plan
  if (plan.conflicts.length)
    throw new Error(`Identity migration: unresolved conflicts:\n${plan.conflicts.join('\n')}`)
  requireLosslessReplace()
  const record = recordFor(reviewed)
  const edited = plan.edits.map(({ path }) => path)
  withScratch(app.dir, edited, (scratch) => {
    const bundle = join(scratch, 'bundle')
    mkdirSync(bundle)
    for (const [name, content] of Object.entries(plan.generated))
      writeFileSync(join(bundle, name), content)
    // It holds whole originals, whatever their access.
    writeFileSync(join(bundle, recordName), recordText(record), { mode: 0o600 })
    try {
      publishSkinBundle(
        scratch,
        join(app.dir, dirname(generatedDir)),
        basename(generatedDir),
        () => {
          const sources = reusedSources(approved(scratch))
          input.beforeStep?.(generatedDir, 'publish')
          const made = join(bundle, 'identity.json')
          refusePrivateSources(app.root, sources, made, `${app.name}/${generatedDir}`)
        },
      )
    } catch (cause) {
      rmSync(bundle, { recursive: true, force: true })
      throw cause
    }
    const done: MigrationRecord['edits'] = []
    try {
      for (const [index, { path, after }] of plan.edits.entries()) {
        const edit = record.edits[index]!
        const content = Buffer.from(after)
        const { mode, before: from } = edit
        replaceFile(app.dir, scratch, { path, mode, from, content }, input.beforeStep)
        done.push(edit)
      }
    } catch (cause) {
      undo(app.dir, scratch, done, cause as Error, input.beforeStep)
    }
  })
  return plan
}

export type RestorePlan = {
  id: string
  files: string[]
  conflicts: string[]
}

function inspectRestore(checkout: string, name: string) {
  const { dir } = openApp(checkout, name)
  refuseLeftovers(dir)
  const record = readRecord(dir)
  if (!record) throw new Error(`Identity migration: ${name} has no migration to restore`)
  const files = record.edits.map(({ path }) => path)
  const conflicts = editedSince(dir, record).map((path) => `${path}: edited since the migration`)
  const state = files.map((path) => currentFile(dir, path)?.hash)
  const id = sha256(JSON.stringify([dir, record, state, conflicts]))
  return { dir, record, plan: { id, files, conflicts } }
}

/** Plan the return to the exact pre-migration files. Never writes. */
export const planIdentityRestore = (checkout: string, app: string): RestorePlan =>
  inspectRestore(checkout, app).plan

/**
 * Refuse as a whole when any later edit would be lost. A partial run can be repeated. The generated
 * directory always stays: no reading of a live App proves that nothing uses it, because a file can
 * be saved or moved meanwhile and import it under a name that only the App's build knows.
 */
export function restoreIdentity(input: {
  checkout: string
  app: string
  plan: string
  beforeStep?: BeforeStep
}) {
  const { dir, record, plan } = inspectRestore(input.checkout, input.app)
  if (plan.id !== input.plan)
    throw new Error('Identity migration: the App changed; plan the restoration again')
  if (plan.conflicts.length)
    throw new Error(`Identity migration: cannot restore:\n${plan.conflicts.join('\n')}`)
  requireLosslessReplace()
  const migrated = record.edits
    .filter(({ path, before }) => currentFile(dir, path)?.hash !== before)
    .map(({ path }) => path)
  withScratch(dir, migrated, (scratch) => putBack(dir, scratch, record.edits, input.beforeStep))
  return plan
}
