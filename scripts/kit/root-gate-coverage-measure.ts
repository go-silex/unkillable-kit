import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import type { Weights } from './root-gate-coverage-weights.ts'

type Run = { count: number; indices: Set<number>; files: Set<string> }

function regular(path: string) {
  if (!lstatSync(path).isFile()) throw new Error(`not a regular file: ${path}`)
}

function readPart(workspace: string, dir: string) {
  if (!lstatSync(dir).isDirectory()) throw new Error(`not a real artifact directory: ${dir}`)
  const manifests = readdirSync(dir).filter((name) => /^part-\d+-\d+\.json$/.test(name))
  if (manifests.length !== 1) throw new Error(`expected one part manifest in ${dir}`)
  regular(`${dir}/${manifests[0]}`)
  const manifest = JSON.parse(readFileSync(`${dir}/${manifests[0]}`, 'utf8'))
  if (
    manifest.version !== 1 ||
    manifest.kind !== 'coverage-part' ||
    manifest.workspace !== workspace ||
    manifest.complete !== true ||
    manifest.exitCode !== 0
  )
    throw new Error(`not a successful ${workspace} part: ${dir}`)
  if (
    !Number.isInteger(manifest.count) ||
    manifest.count < 2 ||
    manifest.count > 8 ||
    !Number.isInteger(manifest.index) ||
    manifest.index < 1 ||
    manifest.index > manifest.count
  )
    throw new Error(`invalid part identity: ${dir}`)
  const blobPath = `${dir}/blob-${manifest.index}-${manifest.count}.json`
  regular(blobPath)
  const blob = readFileSync(blobPath)
  if (createHash('sha256').update(blob).digest('hex') !== manifest.blobSha256)
    throw new Error(`blob digest mismatch: ${dir}`)
  return { manifest, table: JSON.parse(blob.toString('utf8')) }
}
function record(value: unknown, dir: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error(`invalid blob object: ${dir}`)
  return value as Record<string, unknown>
}

function collectFile(
  workspace: string,
  dir: string,
  task: Record<string, unknown>,
  deref: (value: unknown) => unknown,
  run: Run,
  samples: Map<string, number[]>,
) {
  const path = deref(task.filepath)
  const marker = `/${workspace}/`
  const normalized = typeof path === 'string' ? path.replaceAll('\\', '/') : ''
  const offset = normalized.lastIndexOf(marker)
  const name = offset < 0 ? '' : normalized.slice(offset + marker.length)
  const result = record(deref(task.result), dir)
  const state = deref(result.state)
  if (!name || (state !== 'pass' && state !== 'skip') || run.files.has(name))
    throw new Error(`unsuccessful, foreign or duplicate file in ${dir}`)
  run.files.add(name)
  // Vitest skipped the whole file, so its duration does not measure its tests.
  if (state === 'skip') return
  const duration = [
    'environmentLoad',
    'setupDuration',
    'collectDuration',
    'prepareDuration',
  ].reduce<number>(
    (sum, key) => sum + (typeof task[key] === 'number' ? task[key] : 0),
    typeof result.duration === 'number' ? result.duration : 0,
  )
  if (!Number.isFinite(duration) || duration <= 0) throw new Error(`missing duration for ${name}`)
  const values = samples.get(name) ?? []
  values.push(duration)
  samples.set(name, values)
}

// Vitest 5 blobs use flatted references. Extract only file tasks and their timing fields.
function collectFiles(
  workspace: string,
  dir: string,
  table: unknown[],
  version: string,
  run: Run,
  samples: Map<string, number[]>,
) {
  const deref = (value: unknown): unknown =>
    typeof value === 'string' ? table[Number(value)] : value
  const root = table[0]
  if (!Array.isArray(root)) throw new Error(`invalid blob root: ${dir}`)
  if (deref(root[0]) !== version) throw new Error(`blob version mismatch: ${dir}`)
  const files = deref(root[1])
  if (!Array.isArray(files)) throw new Error(`invalid blob files: ${dir}`)
  for (const ref of files) collectFile(workspace, dir, record(deref(ref), dir), deref, run, samples)
}

export function weightsFromBlobs(workspace: string, directories: string[]): Weights {
  const samples = new Map<string, number[]>()
  const runs = new Map<string, Run>()
  for (const dir of directories) {
    const { manifest, table } = readPart(workspace, dir)
    const identity = JSON.stringify([
      manifest.repository,
      manifest.checkoutSha,
      manifest.runId,
      manifest.runAttempt,
      manifest.recipeHash,
      manifest.runnerHash,
      manifest.vitestVersion,
      manifest.count,
    ])
    const run = runs.get(identity) ?? {
      count: manifest.count,
      indices: new Set<number>(),
      files: new Set<string>(),
    }
    if (run.indices.has(manifest.index)) throw new Error(`duplicate part: ${dir}`)
    run.indices.add(manifest.index)
    runs.set(identity, run)
    collectFiles(workspace, dir, table, manifest.vitestVersion, run, samples)
  }
  for (const run of runs.values())
    if (run.indices.size !== run.count) throw new Error('incomplete part set')
  if (!samples.size) throw new Error('no timing samples')
  return Object.fromEntries(
    [...samples]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([name, values]) => {
        values.sort((a, b) => a - b)
        const middle = Math.floor(values.length / 2)
        return [
          name,
          Math.max(
            1,
            Math.round(
              values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2,
            ),
          ),
        ]
      }),
  )
}
