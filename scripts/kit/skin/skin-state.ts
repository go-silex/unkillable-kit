import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import {
  compareFiles,
  fileDigest,
  plainDirectories,
  relativePath,
  type SkinFiles,
  snapshot,
} from './skin-tree.ts'

/** Where one revision lives: the live Product tree or a saved history entry. */
export type SkinPlace = { root: string; manifest: string; record: string }

/** What skin sync last wrote; tracked next to the manifest to tell Product edits apart. */
export type SkinRecord =
  | { schemaVersion: 1; state: 'removed' }
  | {
      schemaVersion: 1
      state: 'installed'
      sourceVersion: string
      directory: string
      manifest: string
      files: SkinFiles
    }

export type SkinState = {
  manifest: string | null
  record: SkinRecord | null
  recordDigest: string | null
  sourceVersion?: string
  directory?: string
  files: SkinFiles | null
}

function json(path: string, label: string): Record<string, unknown> {
  let value: unknown
  try {
    value = JSON.parse(readFileSync(path, 'utf8'))
  } catch (cause) {
    throw new Error(`Skin sync: cannot read ${label} as JSON`, { cause })
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Skin sync: ${label} must be an object`)
  }
  return value as Record<string, unknown>
}

function parseRecord(path: string): SkinRecord {
  const value = json(path, 'record')
  if (value.schemaVersion !== 1) throw new Error('Skin sync: record.schemaVersion must be 1')
  if (value.state === 'removed') return { schemaVersion: 1, state: 'removed' }
  const { sourceVersion, directory, manifest, files } = value
  const digests = files && typeof files === 'object' ? Object.values(files) : []
  if (
    value.state !== 'installed' ||
    typeof sourceVersion !== 'string' ||
    typeof manifest !== 'string' ||
    Array.isArray(files) ||
    !digests.every((digest) => typeof digest === 'string')
  ) {
    throw new Error('Skin sync: record must describe an installed or removed Skin')
  }
  return {
    schemaVersion: 1,
    state: 'installed',
    sourceVersion,
    directory: relativePath(directory, 'record.directory'),
    manifest,
    files: files as SkinFiles,
  }
}

export function readPlace(place: SkinPlace): SkinState {
  const manifest = fileDigest(place.manifest)
  const recordDigest = fileDigest(place.record)
  const record = recordDigest ? parseRecord(place.record) : null
  let sourceVersion: string | undefined
  // Sync manages the directory it recorded; an edited manifest cannot redirect it elsewhere.
  let directory = record?.state === 'installed' ? record.directory : undefined
  if (manifest) {
    const value = json(place.manifest, 'manifest')
    directory ??= relativePath(value.directory, 'manifest.directory')
    if (typeof value.sourceVersion === 'string') sourceVersion = value.sourceVersion
  }
  if (directory) plainDirectories(place.root, directory)
  const files = directory ? snapshot(join(place.root, directory)) : null
  return {
    manifest,
    record,
    recordDigest,
    ...(sourceVersion === undefined ? {} : { sourceVersion }),
    ...(directory === undefined ? {} : { directory }),
    files,
  }
}

/** Differences between the live copy and what skin sync last wrote there. */
export function skinConflicts(state: SkinState, name: string): string[] {
  const { record } = state
  if (record?.state !== 'installed') {
    return state.manifest ? [`${name}: not recorded by skin sync`] : []
  }
  const conflicts: string[] = []
  if (state.manifest !== record.manifest) {
    conflicts.push(`${name}: ${state.manifest ? 'edited' : 'missing'} locally`)
  }
  const { added, changed, removed } = compareFiles(record.files, state.files ?? {})
  const prefix = `${state.directory ?? record.directory}/`
  for (const path of added) conflicts.push(`${prefix}${path}: added locally`)
  for (const path of changed) conflicts.push(`${prefix}${path}: edited locally`)
  for (const path of removed) conflicts.push(`${prefix}${path}: deleted locally`)
  return conflicts
}

export const manifestText = (sourceVersion: string, directory: string) =>
  `${JSON.stringify({ schemaVersion: 1, sourceVersion, directory }, null, 2)}\n`

export type SkinLayout = { name: string; live: SkinPlace; sync: string; history: string }

/** Sync state sits beside the manifest: `<name>.sync/record.json` and `<name>.sync/history/N`. */
export function skinLayout(manifestPath: string): SkinLayout {
  const manifest = resolve(manifestPath)
  const root = dirname(manifest)
  const sync = join(root, `${basename(manifest, '.json')}.sync`)
  plainDirectories(root, basename(sync))
  const live: SkinPlace = { root, manifest, record: join(sync, 'record.json') }
  return { name: basename(manifest), live, sync, history: join(sync, 'history') }
}

export function historyEntries(history: string): number[] {
  if (!lstatSync(history, { throwIfNoEntry: false })) return []
  return readdirSync(history)
    .filter((name) => /^[1-9]\d*$/.test(name))
    .map(Number)
    .sort((a, b) => a - b)
}

export function entryPlace({ name, history }: SkinLayout, entry: number): SkinPlace {
  const root = join(history, String(entry))
  return { root, manifest: join(root, name), record: join(root, 'record.json') }
}
