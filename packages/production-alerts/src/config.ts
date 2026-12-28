import { type DatabaseTarget, MAX_TARGETS, record, type WorkerTarget } from './types'

export const CONFIG_PATH = 'config/product/production-alerts.json'
const DEFAULT_THRESHOLDS = {
  http5xx: 5,
  d1RowsRead: 100_000,
  d1DurationMs: 250,
  windowMinutes: 20,
}
export const INGESTION_DELAY_MINUTES = 2

export class ConfigError extends Error {}

function object(value: unknown, keys: readonly string[], what: string): Record<string, unknown> {
  const fields = record(value)
  if (!fields || Object.keys(fields).some((key) => !keys.includes(key)))
    throw new ConfigError(`Invalid ${what}: expected only ${keys.join(', ')}`)
  return fields
}

const LABEL = /^[A-Za-z][A-Za-z0-9 -]{0,39}$/
const WORKER_NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/
const DATABASE_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/

function readTargets<Key extends 'name' | 'id'>(
  value: unknown,
  key: Key,
  pattern: RegExp,
  what: string,
): ({ label: string } & Record<Key, string>)[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_TARGETS)
    throw new ConfigError(`${what} must have 1–${MAX_TARGETS} targets`)
  const identities = new Set<string>()
  const labels = new Set<string>()
  return value.map((entry) => {
    const fields = object(entry, [key, 'label'], `${what} target`)
    const id = fields[key]
    const label = fields.label
    if (typeof id !== 'string' || !pattern.test(id) || identities.has(id))
      throw new ConfigError(`${what} target ${key} is invalid or duplicated`)
    if (typeof label !== 'string' || !LABEL.test(label) || labels.has(label.toLowerCase()))
      throw new ConfigError(`${what} target label is invalid or duplicated`)
    identities.add(id)
    labels.add(label.toLowerCase())
    return { label, [key]: id } as { label: string } & Record<Key, string>
  })
}

export function integer(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
  name: string,
): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max)
    throw new ConfigError(`${name} must be an integer from ${min} to ${max}`)
  return value
}

type Config = {
  workers: WorkerTarget[]
  databases: DatabaseTarget[]
  thresholds: typeof DEFAULT_THRESHOLDS
}

export function readConfig(text: string | undefined): Config {
  return validateConfig(parseConfigJson(text))
}

export function minifyConfig(text: string | undefined): string {
  const value = parseConfigJson(text)
  validateConfig(value)
  return JSON.stringify(value)
}

function parseConfigJson(text: string | undefined): unknown {
  if (text === undefined)
    throw new ConfigError(`Missing ${CONFIG_PATH} while production alerts are enabled`)
  try {
    return JSON.parse(text)
  } catch {
    throw new ConfigError(`Invalid JSON in ${CONFIG_PATH}`)
  }
}

function validateConfig(value: unknown): Config {
  const root = object(value, ['targets', 'thresholds'], CONFIG_PATH)
  const targets = object(root.targets, ['workers', 'databases'], 'targets')
  const defaults = DEFAULT_THRESHOLDS
  const limits =
    root.thresholds === undefined
      ? {}
      : object(root.thresholds, Object.keys(defaults), 'thresholds')
  return {
    workers: readTargets(targets.workers, 'name', WORKER_NAME, 'targets.workers'),
    databases: readTargets(targets.databases, 'id', DATABASE_ID, 'targets.databases'),
    thresholds: {
      http5xx: integer(limits.http5xx, defaults.http5xx, 1, 1_000_000, 'thresholds.http5xx'),
      d1RowsRead: integer(
        limits.d1RowsRead,
        defaults.d1RowsRead,
        1,
        Number.MAX_SAFE_INTEGER,
        'thresholds.d1RowsRead',
      ),
      d1DurationMs: integer(
        limits.d1DurationMs,
        defaults.d1DurationMs,
        1,
        60_000,
        'thresholds.d1DurationMs',
      ),
      windowMinutes: integer(
        limits.windowMinutes,
        defaults.windowMinutes,
        20,
        60,
        'thresholds.windowMinutes',
      ),
    },
  }
}

export function requiredEnv(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
  pattern: RegExp,
): string {
  const value = env[key]
  if (value && pattern.test(value)) return value
  throw new ConfigError(`Missing or invalid ${key}`)
}
