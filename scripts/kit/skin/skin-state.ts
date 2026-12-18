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

type Recorded = { digest: string; tree: SkinTree }
type Generation = { number: number; manifest?: string; recorded?: Recorded }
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
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return undefined
  const record = join(root, stateName)
  if (!regularFile(record)) return undefined
  const value = JSON.parse(readFileSync(record, 'utf8'))
  if (value?.schemaVersion === 1 && value.state === 'removed') return { number }
  if (
    value?.schemaVersion !== 1 ||
    value.state !== 'installed' ||
    typeof value.digest !== 'string' ||
    !value.tree?.files ||
    !value.tree?.modes
  ) {
    throw new Error(`Skin sync: invalid generation state at ${record}`)
  }
  return {
    number,
    manifest: join(root, manifestName),
    recorded: { digest: value.digest, tree: value.tree },
  }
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
  for (const part of directory.split('/')) {
    root = join(root, part)
    if (!lstatSync(root).isDirectory())
      throw new Error(`Skin sync: ${root} must be a local directory`)
  }
  return root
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

export const stateDigest = (state: SkinState) =>
  sha256(JSON.stringify([state.manifestDigest, state.manifestMode, treeDigest(state.tree)]))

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
  const digest = stateDigest(readGeneration({ number: 1, manifest })!)
  return { schemaVersion: 1, state: 'installed', digest, tree: copy.tree }
}
