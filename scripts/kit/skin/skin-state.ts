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
  const manifest = join(root, manifestName)
  if (!regularFile(manifest)) throw new Error(`Skin sync: missing manifest ${manifest}`)
  return { number, manifest, recorded: { digest: value.digest, tree: value.tree } }
}

/** An occupied but unpublished name is not a generation and still cannot be overwritten. */
export function revisions(layout: SkinLayout, limit: 1 | 2 = 2) {
  const numbers = readdirSync(layout.root)
    .filter((name) => name.startsWith(layout.prefix))
    .map((name) => name.slice(layout.prefix.length))
    .filter((name) => /^[1-9]\d*$/.test(name))
    .map(Number)
    .filter(Number.isSafeInteger)
    .sort((a, b) => b - a)
  const current: Generation[] = []
  for (const number of numbers) {
    const entry = generation(layout, number)
    if (entry) current.push(entry)
    if (current.length === limit) break
  }
  const usesBaseline = !current.length || (limit === 2 && current.length === 1)
  const baseline = usesBaseline && regularFile(layout.baseline) ? layout.baseline : undefined
  return {
    active: current[0] ?? { number: 0, manifest: baseline },
    previous: current[1] ?? (current.length ? { number: 0, manifest: baseline } : undefined),
  }
}

function localDirectory(root: string, directory: string) {
  for (const part of directory.split('/')) {
    root = join(root, part)
    if (!lstatSync(root).isDirectory())
      throw new Error(`Skin sync: ${root} must be a local directory`)
  }
  return root
}

export function readGeneration(entry: Generation): SkinState | undefined {
  if (!entry.manifest) return undefined
  const manifest = entry.manifest
  const manifestMode = regularFile(manifest)!.mode & 0o7777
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
  manifestMode?: number
}

/** Prepare an unpublished bundle without ever writing into the Product. */
export function stageGeneration(layout: SkinLayout, copy?: SkinCopy) {
  const scratch = mkdtempSync(join(dirname(layout.root), '.kit-skin-'))
  const bundle = join(scratch, 'bundle')
  mkdirSync(bundle, { mode: 0o755 })
  if (!copy) {
    writeFileSync(join(bundle, stateName), '{"schemaVersion":1,"state":"removed"}\n', {
      flag: 'wx',
    })
    return { scratch, bundle, digest: treeDigest(readSkinTree(bundle)) }
  }
  copySkinTree(copy.source, join(bundle, copyName), copy.tree)
  const manifest = join(bundle, manifestName)
  const bytes = `${JSON.stringify({ schemaVersion: 1, sourceVersion: copy.sourceVersion, directory: copyName }, null, 2)}\n`
  writeFileSync(manifest, bytes, { flag: 'wx', mode: 0o600 })
  chmodSync(manifest, copy.manifestMode ?? 0o644)
  const digest = stateDigest(readGeneration({ number: 1, manifest })!)
  const record = { schemaVersion: 1, state: 'installed', digest, tree: copy.tree }
  writeFileSync(join(bundle, stateName), `${JSON.stringify(record)}\n`, { flag: 'wx' })
  return { scratch, bundle, digest: treeDigest(readSkinTree(bundle)) }
}
