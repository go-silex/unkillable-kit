import { existsSync, lstatSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { sha256 } from '../skin/skin-tree.ts'
import { type AppFile, type LegacyApp, readAppFile } from './app-files.ts'

/** App-relative directory that holds the typed identity, its CSS and the migration record. */
export const generatedDir = 'src/visual-identity'
export const recordName = 'migration.json'
/** Private working directory of one run, in the App. */
export const scratchPrefix = '.identity-migration-'

type RecordedEdit = {
  path: string
  mode: number
  before: string
  after: string
  /** Exact original bytes, in base64 so that style scanners do not read them. */
  original: string
}
export type MigrationRecord = {
  schemaVersion: 1
  /** Digest of the target, its source path and the decisions that were applied. */
  request: string
  /** Checkout-relative Product source of the generated files, when the target named one. */
  source?: string
  generated: Record<string, string>
  /** Digest of the files that the command read and did not edit, as the migration found them. */
  others: string
  edits: RecordedEdit[]
  /** Digest of everything above, so that a missing entry is noticed before anything is restored. */
  digest: string
}

export const sealRecord = (content: Omit<MigrationRecord, 'digest'>): MigrationRecord => ({
  ...content,
  digest: sha256(JSON.stringify(content)),
})
export const recordText = (record: MigrationRecord) => `${JSON.stringify(record, null, 2)}\n`

/** What the App holds beside the edited and generated files; new, changed and deleted files show. */
export function otherFiles({ files }: LegacyApp, edits: readonly { path: string }[]): string {
  const edited = new Set(edits.map(({ path }) => path))
  return sha256(
    JSON.stringify(
      [...files]
        .filter(([path]) => !(edited.has(path) || path.startsWith(`${generatedDir}/`)))
        .map(([path, { hash }]) => [path, hash]),
    ),
  )
}

const digest = /^[a-f0-9]{64}$/
/** The only files that a migration edits and restores. */
export const isEditable = (path: unknown) =>
  typeof path === 'string' &&
  (path === 'index.html' || path.startsWith('src/')) &&
  !path.startsWith(`${generatedDir}/`) &&
  !path.includes('\\') &&
  path.split('/').every((part) => part !== '' && part !== '.' && part !== '..')

function isRecordedEdit(value: RecordedEdit | null): boolean {
  return (
    isEditable(value?.path) &&
    Number.isInteger(value?.mode) &&
    digest.test(value!.before) &&
    digest.test(value!.after) &&
    typeof value?.original === 'string' &&
    sha256(Buffer.from(value.original, 'base64')) === value.before
  )
}

/** A record decides what restoration writes, so any unexpected shape is refused. */
export function readRecord(dir: string): MigrationRecord | undefined {
  if (!lstatSync(join(dir, generatedDir), { throwIfNoEntry: false })) return undefined
  const label = `${generatedDir}/${recordName}`
  let value: MigrationRecord
  let source: string
  try {
    source = readAppFile(dir, label).bytes.toString('utf8')
    value = JSON.parse(source)
  } catch (cause) {
    throw new Error(`Identity migration: ${generatedDir} exists without a readable record`, {
      cause,
    })
  }
  const { digest: _, ...content } = value ?? {}
  const generated = Object.entries(value?.generated ?? {})
  if (
    value?.schemaVersion !== 1 ||
    typeof value.request !== 'string' ||
    !['string', 'undefined'].includes(typeof value.source) ||
    !digest.test(value.others) ||
    generated.length === 0 ||
    !generated.every(
      ([name, hash]) => /^identity\.(?:json|css)$/.test(name) && digest.test(hash),
    ) ||
    !Array.isArray(value.edits) ||
    !value.edits.every(isRecordedEdit) ||
    source !== recordText(sealRecord(content))
  )
    throw new Error(
      `Identity migration: invalid ${label}; it changed since the migration, put it back first`,
    )
  return value
}

/** Directories on the way are checked too, so a link cannot redirect a restored file. */
export function currentFile(dir: string, path: string): AppFile | undefined {
  const parts = path.split('/')
  for (let depth = 1; depth < parts.length; depth++) {
    if (!lstatSync(join(dir, ...parts.slice(0, depth)), { throwIfNoEntry: false })?.isDirectory())
      return undefined
  }
  return lstatSync(join(dir, path), { throwIfNoEntry: false })?.isFile()
    ? readAppFile(dir, path)
    : undefined
}

/**
 * A finished migration is a no-op for the same request while its generated files are intact.
 * Returns the migrated App files that the Product has edited since; they stay untouched.
 */
export function recordState(dir: string, record: MigrationRecord, request: string): string[] {
  const pending = record.edits.filter(({ path, before }) => currentFile(dir, path)?.hash === before)
  if (pending.length === record.edits.length)
    throw new Error(
      `Identity migration: the App has its original files, but ${generatedDir} remains; run restore to remove it, or delete it yourself once no file uses it, then plan again`,
    )
  if (pending.length)
    throw new Error(
      `Identity migration: ${pending.map(({ path }) => path).join(', ')} not migrated; restore the App, then plan again`,
    )
  const edited = editedSince(dir, record)
  const generated = edited.filter((path) => path.startsWith(`${generatedDir}/`))
  if (generated.length)
    throw new Error(
      `Identity migration: ${generated.join(', ')} changed since the migration and left as is; ${generatedDir} is generated, so put it back and change ${record.source ?? 'the target or decisions'} instead`,
    )
  if (record.request !== request)
    throw new Error(
      `Identity migration: already migrated with another target or decisions${record.source ? ` (from ${record.source})` : ''}; restore the App, then plan again`,
    )
  return edited
}

/** Paths that differ from what the migration wrote, which restoration would lose. */
export function editedSince(dir: string, record: MigrationRecord): string[] {
  const edited = record.edits
    .filter(({ path, before, after, mode }) => {
      const current = currentFile(dir, path)
      return !current || current.mode !== mode || ![before, after].includes(current.hash)
    })
    .map(({ path }) => path)
  const expected = new Set([...Object.keys(record.generated), recordName])
  for (const name of new Set([...readdirSync(join(dir, generatedDir)), ...expected])) {
    const path = `${generatedDir}/${name}`
    const hash = record.generated[name]
    if (!expected.has(name) || (hash && currentFile(dir, path)?.hash !== hash)) edited.push(path)
  }
  return edited
}

/** A killed run may leave the only copy of an edit there, so the owner looks before going on. */
export function refuseLeftovers(dir: string, own?: string) {
  const found = readdirSync(dir).filter(
    (name) => name.startsWith(scratchPrefix) && join(dir, name) !== own,
  )
  if (!found.length) return
  // The App may need the directory back, and the record in it is what `restore` works from.
  const bundle = lstatSync(join(dir, generatedDir), { throwIfNoEntry: false })
    ? undefined
    : found.find((name) => existsSync(join(dir, name, 'bundle', recordName)))
  throw new Error(
    `Identity migration: ${found.join(', ')} remains from an interrupted run and may hold an edit; ${bundle ? `move ${bundle}/bundle back to ${generatedDir}, then ` : ''}review it and move it out of the App first`,
  )
}
