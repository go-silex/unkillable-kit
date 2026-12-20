import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { readManifest } from './local-skin.ts'
import {
  copySkinTree,
  gitFileIdentity,
  gitFiles,
  readSkinTree,
  relativePath,
  type SkinTree,
  sha256,
  treeDigest,
} from './skin-tree.ts'

const manifestName = 'manifest.json'
const stateName = 'state.json'
const copyName = 'copy'

type SkinState = {
  manifest: string
  manifestDigest: string
  manifestMode: number
  sourceVersion: string
  source: string
  tree: SkinTree
  recorded?: Recorded
}

type Recorded = { manifest: string; files: SkinTree['files'] }
type Generation = {
  number: number
  manifest?: string
  recorded?: Recorded
  localRecord?: { rootMode: number; recordMode: number; digest: string }
}
export type SkinLayout = { root: string; prefix: string; baseline: string }

export function skinLayout(manifestPath: string): SkinLayout {
  const baseline = resolve(manifestPath)
  return { root: dirname(baseline), prefix: `${basename(baseline)}.skin-`, baseline }
}

function regularFile(path: string) {
  const stats = lstatSync(path, { throwIfNoEntry: false })
  if (stats && !stats.isFile()) throw new Error(`Skin sync: ${path} must be a regular file`)
  return stats
}

function generation(layout: SkinLayout, number: number): Generation | undefined {
  const root = join(layout.root, `${layout.prefix}${number}`)
  const directory = lstatSync(root, { throwIfNoEntry: false })
  if (!directory?.isDirectory()) return undefined
  const record = join(root, stateName)
  const stat = regularFile(record)
  if (!stat) return undefined
  const bytes = readFileSync(record)
  const value = JSON.parse(bytes.toString('utf8'))
  const localRecord = {
    rootMode: directory.mode & 0o7777,
    recordMode: stat.mode & 0o7777,
    digest: sha256(bytes),
  }
  if (value?.schemaVersion === 1 && value.state === 'removed') return { number, localRecord }
  if (
    value?.schemaVersion !== 1 ||
    value.state !== 'installed' ||
    !isGitFileIdentity(value.manifest) ||
    !value.files ||
    typeof value.files !== 'object' ||
    Array.isArray(value.files) ||
    !Object.values(value.files).every(isGitFileIdentity)
  ) {
    throw new Error(`Skin sync: invalid generation state at ${record}`)
  }
  return {
    number,
    manifest: join(root, manifestName),
    recorded: { manifest: value.manifest, files: value.files },
    localRecord,
  }
}

function isGitFileIdentity(value: unknown): value is string {
  return typeof value === 'string' && /^100(?:644|755):[a-f0-9]{64}$/.test(value)
}

/** An occupied but unpublished name is not a generation and still cannot be overwritten. */
export function activeGeneration(layout: SkinLayout): Generation {
  const numbers = readdirSync(layout.root)
    .filter((name) => name.startsWith(layout.prefix))
    .map((name) => name.slice(layout.prefix.length))
    .filter((name) => /^[1-9]\d*$/.test(name))
    .map(Number)
    .filter(Number.isSafeInteger)
    .sort((a, b) => b - a)
  for (const number of numbers) {
    const entry = generation(layout, number)
    if (entry) return entry
  }
  return { number: 0, manifest: regularFile(layout.baseline) ? layout.baseline : undefined }
}

function requireManifest(path: string) {
  const stat = regularFile(path)
  if (!stat) throw new Error(`Skin sync: missing manifest ${path}`)
  return stat
}

/** Read-only selection; a malformed installed state is never mistaken for removal. */
export function installedSkinManifest(manifestPath: string): string | undefined {
  const active = activeGeneration(skinLayout(manifestPath))
  if (active.manifest) {
    requireManifest(active.manifest)
    return active.manifest
  }
  if (active.number > 0) return undefined
  throw new Error(`Skin sync: missing manifest ${manifestPath}`)
}

function localDirectory(root: string, directory: string) {
  let current = root
  for (const part of directory.split('/')) {
    current = join(current, part)
    if (!lstatSync(current).isDirectory())
      throw new Error(`Skin sync: ${current} must be a local directory`)
  }
  return current
}

/** Fingerprint the remaining payload when the manifest is missing. */
export function remainingCopy(manifest: string) {
  const path = join(dirname(manifest), copyName)
  return lstatSync(path, { throwIfNoEntry: false }) ? readSkinTree(path) : undefined
}

export function readGeneration(entry: Generation): SkinState | undefined {
  if (!entry.manifest) return undefined
  const manifest = entry.manifest
  const manifestMode = requireManifest(manifest).mode & 0o7777
  const { directory, sourceVersion } = readManifest(manifest)
  // The published record tracks the copy, not a local edit that points to another directory.
  const source = localDirectory(
    dirname(manifest),
    entry.number > 0 ? copyName : relativePath(directory, 'directory'),
  )
  return {
    manifest,
    manifestDigest: sha256(readFileSync(manifest)),
    manifestMode,
    sourceVersion,
    source,
    tree: readSkinTree(source),
    recorded: entry.recorded,
  }
}

export type SkinCopy = {
  source: string
  sourceVersion: string
  tree: SkinTree
}

/** Prepare an unpublished bundle without ever writing into the Product. */
export function stageGeneration(layout: SkinLayout, copy?: SkinCopy) {
  const scratch = mkdtempSync(join(dirname(layout.root), '.kit-skin-'))
  const bundle = join(scratch, 'bundle')
  mkdirSync(bundle, { mode: 0o700 })
  const record = copy ? stageCopy(bundle, copy) : { schemaVersion: 1, state: 'removed' }
  writeMetadata(join(bundle, stateName), record)
  // Scratch remains private until rename; the published wrapper must not inherit the adopter's umask.
  chmodSync(bundle, 0o755)
  return { scratch, bundle, digest: treeDigest(readSkinTree(bundle)) }
}

function writeMetadata(path: string, value: unknown) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
  chmodSync(path, 0o644)
}

function stageCopy(bundle: string, copy: SkinCopy) {
  copySkinTree(copy.source, join(bundle, copyName), copy.tree)
  const manifest = join(bundle, manifestName)
  writeMetadata(manifest, {
    schemaVersion: 1,
    sourceVersion: copy.sourceVersion,
    directory: copyName,
  })
  return {
    schemaVersion: 1,
    state: 'installed',
    manifest: gitFileIdentity(sha256(readFileSync(manifest)), 0o644),
    files: gitFiles(copy.tree),
  }
}
