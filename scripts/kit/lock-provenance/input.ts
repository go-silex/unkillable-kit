import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { parseJsoncStrict } from '../lib/jsonc-strict'

export type Dict = Record<string, unknown>

export function record(value: unknown, label: string, repair?: string): Dict {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object${repair ? `; ${repair}` : ''}`)
  }
  return value as Dict
}

export function readText(root: string, file: string): string {
  const path = join(root, file)
  if (!statSync(path).isFile()) throw new Error('not a regular file')
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(path))
}

export function parseJson(text: string): unknown {
  try {
    JSON.parse(text) // JSON, not JSONC; the second parser additionally refuses duplicate keys.
  } catch {
    throw new Error('invalid JSON')
  }
  return parseJsoncStrict(text.replace(/\r/g, ''))
}

export const nameShape = /^(?:@[\w.-]+\/)?[\w.-]+$/
const idShape = /^((?:@[\w.-]+\/)?[\w.-]+)@(.+)$/

export function splitId(id: string) {
  const [, name, spec] = idShape.exec(id) ?? []
  return name && spec ? { name, spec } : undefined
}

const number = '(?:0|[1-9]\\d*)'
const preId = `(?:${number}|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)`
const suffix = `(?:-${preId}(?:\\.${preId})*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?`
export const version = new RegExp(`^${number}\\.${number}\\.${number}${suffix}$`)
const component = `(?:${number}|[xX*])`
const partial = `[vV]?${component}(?:\\.${component}){0,2}${suffix}`
const comparator = new RegExp(`^(?:[~^]|~>|>=|<=|>|<|=)?${partial}$`)
const hyphen = new RegExp(`^${partial}\\s+-\\s+${partial}$`)

export function isRange(spec: string): boolean {
  if (/^(?:\*|x)$/i.test(spec.trim())) return false
  return spec.split('||').every((part) => {
    const clause = part.trim().replace(/(~>|>=|<=|[><=~^])\s+/g, '$1')
    return hyphen.test(clause) || clause.split(/\s+/).every((token) => comparator.test(token))
  })
}

export function names(value: unknown, label: string, repair?: string): string[] {
  if (
    !(
      Array.isArray(value) &&
      value.every((name) => typeof name === 'string' && nameShape.test(name))
    )
  ) {
    throw new Error(`${label} must be an array of package names${repair ? `; ${repair}` : ''}`)
  }
  return value
}
