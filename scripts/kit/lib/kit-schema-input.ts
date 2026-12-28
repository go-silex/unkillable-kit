import { readFileSync } from 'node:fs'

export const idPattern = /^[A-Za-z0-9_]+$/
/** The Kit SQL source: the directory `@kit/db/kit-schema` reads (ADR-0027 D9). */
export const KIT_SCHEMA_SOURCE = 'packages/db/kit-schema'
const shaPattern = /^[0-9a-f]{64}$/
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export interface SchemaModule {
  id: string
  file: string
  set: string
  kitSha256: string
}

export interface SchemaRecord {
  kitSha256: string
  productFile: string
}

export type Manifest = Record<string, unknown> & {
  modules: Record<string, SchemaRecord>
  sets?: string[]
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readJson<T>(file: string, kind: string, validate: (obj: unknown) => T): T {
  let obj: unknown
  try {
    obj = JSON.parse(decoder.decode(readFileSync(file)))
  } catch {
    throw new Error(`invalid ${kind} JSON\nkit-schema-sync: invalid ${kind} JSON`)
  }
  try {
    return validate(obj)
  } catch (error) {
    throw new Error(`${(error as Error).message}\nkit-schema-sync: invalid ${kind} JSON`)
  }
}

function validateModule(m: unknown): asserts m is SchemaModule {
  if (
    !isObject(m) ||
    typeof m.id !== 'string' ||
    typeof m.file !== 'string' ||
    typeof m.set !== 'string' ||
    typeof m.kitSha256 !== 'string'
  ) {
    throw new Error('catalog module requires id, file, set, kitSha256')
  }
  if (!idPattern.test(m.id)) throw new Error(`invalid module id: ${m.id}`)
  if (!idPattern.test(m.set)) throw new Error(`invalid module set: ${m.set}`)
  if (!/^[0-9]{4}_[A-Za-z0-9_.-]+\.sql$/.test(m.file) || m.file.includes('..')) {
    throw new Error(`invalid catalog file: ${m.file}`)
  }
  if (!shaPattern.test(m.kitSha256)) throw new Error(`invalid kitSha256 for ${m.id}`)
}

export function readCatalog(file: string): { sourceRoot: string; modules: SchemaModule[] } {
  return readJson(file, 'catalog', (obj) => {
    if (!isObject(obj) || obj.version !== 1) throw new Error('catalog version must be 1')
    const sourceRoot = validateSourceRoot(obj.source_root)
    if (!Array.isArray(obj.modules)) throw new Error('catalog modules must be an array')
    const seenIds = new Set<string>()
    const seenFiles = new Set<string>()
    for (const m of obj.modules as unknown[]) {
      validateModule(m)
      if (seenIds.has(m.id)) throw new Error(`duplicate module id: ${m.id}`)
      if (seenFiles.has(m.file)) throw new Error(`duplicate catalog file: ${m.file}`)
      seenIds.add(m.id)
      seenFiles.add(m.file)
    }
    return { sourceRoot, modules: obj.modules as SchemaModule[] }
  })
}

function validateSourceRoot(sourceRoot: unknown): string {
  if (typeof sourceRoot !== 'string' || !sourceRoot) throw new Error('catalog source_root required')
  if (
    sourceRoot.includes('..') ||
    sourceRoot.startsWith('/') ||
    /[\t\n\0\uD800-\uDFFF]/u.test(sourceRoot)
  )
    throw new Error('invalid catalog source_root')
  return sourceRoot
}

export function validateRecord(id: string, v: unknown) {
  if (!idPattern.test(id)) throw new Error(`invalid manifest id: ${id}`)
  if (!isObject(v) || typeof v.kitSha256 !== 'string' || typeof v.productFile !== 'string') {
    throw new Error(`invalid manifest entry: ${id}`)
  }
  if (!shaPattern.test(v.kitSha256)) throw new Error(`invalid manifest kitSha256: ${id}`)
  if (
    !/^migrations\/[0-9]{4}_[A-Za-z0-9_.-]+\.sql$/.test(v.productFile) ||
    v.productFile.includes('..')
  ) {
    throw new Error(`invalid manifest productFile: ${id}`)
  }
}

export function readManifest(file: string): Manifest {
  return readJson(file, 'manifest', (obj) => {
    if (!isObject(obj) || obj.version !== 1) throw new Error('manifest version must be 1')
    if (!isObject(obj.modules)) throw new Error('manifest modules must be an object')
    if (
      Object.hasOwn(obj, 'sets') &&
      (!Array.isArray(obj.sets) ||
        obj.sets.some((s: unknown) => typeof s !== 'string' || !idPattern.test(s)))
    ) {
      throw new Error('manifest sets must be an array of set ids')
    }
    for (const [id, v] of Object.entries(obj.modules)) validateRecord(id, v)
    return obj as Manifest
  })
}
