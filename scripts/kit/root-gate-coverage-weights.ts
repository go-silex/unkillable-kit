import { existsSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, posix } from 'node:path'
import { parsePackageManifest } from './lib/jsonc-strict.ts'

const KIT_WEIGHTS = 'config/kit/coverage-file-weights.json'
const PRODUCT_WEIGHTS = 'config/product/coverage-file-weights.json'
export const DEFAULT_WEIGHT = 1000
export type Weights = Record<string, number>

type IsProduct = (workspace: string) => boolean

function validWeights(value: unknown): Weights | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const entries = Object.entries(value)
  if (
    !entries.length ||
    entries.some(
      ([name, weight]) =>
        !name ||
        isAbsolute(name) ||
        name.includes('\\') ||
        posix.normalize(name) !== name ||
        name === '..' ||
        name.startsWith('../') ||
        typeof weight !== 'number' ||
        !Number.isFinite(weight) ||
        weight <= 0,
    )
  )
    return
  return Object.fromEntries(entries) as Weights
}

function readWeightFile(root: string, file: string): Record<string, unknown> | undefined {
  const path = `${root}/${file}`
  if (!existsSync(path)) return
  const stat = statSync(path)
  if (!stat.isFile()) throw new Error(`test-coverage: invalid weights file: ${file}`)
  if (stat.size > 4 * 1024 * 1024)
    throw new Error(`test-coverage: weights file exceeds 4 MiB: ${file}`)
  let data: unknown
  try {
    data = parsePackageManifest(readFileSync(path, 'utf8'))
  } catch {
    return
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return
  return data as Record<string, unknown>
}

export function readAppWeights(root: string, file: string, workspace: string): Weights | undefined {
  return validWeights(readWeightFile(root, file)?.[workspace])
}

function addWeights(
  data: Record<string, unknown>,
  file: string,
  product: boolean,
  partitions: ReadonlyMap<string, string>,
  isProduct: IsProduct,
  omitted: ReadonlySet<string>,
  result: Map<string, Weights>,
) {
  for (const [workspace, value] of Object.entries(data)) {
    if (isProduct(workspace) !== product || !workspace.startsWith('apps/'))
      throw new Error(`test-coverage: ${file} names an App of the wrong owner: ${workspace}`)
    if (!product && omitted.has(workspace)) continue
    if (!partitions.has(workspace))
      throw new Error(
        `test-coverage: stale weights App: ${workspace}; remove its entry from ${file} when removing its partition declaration`,
      )
    const weights = validWeights(value)
    if (weights) result.set(workspace, weights)
  }
}

// Invalid timing data changes performance only: use native sharding for that App.
export function loadWeights(
  root: string,
  partitions: ReadonlyMap<string, string>,
  isProduct: IsProduct,
  omitted: ReadonlySet<string> = new Set(),
) {
  const result = new Map<string, Weights>()
  for (const [file, product] of [
    [KIT_WEIGHTS, false],
    [PRODUCT_WEIGHTS, true],
  ] as const) {
    const data = readWeightFile(root, file)
    if (data) addWeights(data, file, product, partitions, isProduct, omitted, result)
  }
  return result
}

// A stable path order and first lightest bin make the result independent of discovery order.
export function weightedParts(
  files: readonly string[],
  count: number,
  weights: Weights,
): string[][] {
  const parts = Array.from({ length: count }, () => [] as string[])
  const loads = Array<number>(count).fill(0)
  for (const file of [...new Set(files)].sort((a, b) => {
    const difference = (weights[b] ?? DEFAULT_WEIGHT) - (weights[a] ?? DEFAULT_WEIGHT)
    return difference || (a < b ? -1 : a > b ? 1 : 0)
  })) {
    let lightest = 0
    for (let i = 1; i < count; i++) if (loads[i] < loads[lightest]) lightest = i
    parts[lightest].push(file)
    loads[lightest] += weights[file] ?? DEFAULT_WEIGHT
  }
  return parts
}
