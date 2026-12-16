import { execFileSync } from 'node:child_process'

const DEP_SECTIONS = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
] as const
const BUNDLED_SECTIONS = ['bundledDependencies', 'bundleDependencies'] as const
const OVERRIDE_SECTIONS = ['overrides', 'resolutions'] as const

export type AppManifest = {
  name?: string
  depEntries: [string, string][]
  bundled: string[]
  imports: string[]
}
export type Result<T> = { ok: true; value: T } | { ok: false; reason: string }

function gitBlob(root: string, revision: string, path: string): string {
  return execFileSync('git', ['--no-replace-objects', 'cat-file', 'blob', `${revision}:${path}`], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function collectValues(value: unknown, out: string[], label: string): string | undefined {
  if (value === null || value === undefined) return undefined
  if (typeof value === 'string') return void out.push(value)
  const items = Array.isArray(value) ? value : isObjectRecord(value) ? Object.values(value) : null
  if (!items) return `invalid ${label}`
  for (const item of items) {
    const err = collectValues(item, out, label)
    if (err) return err
  }
  return undefined
}

function collectOverrideTokens(value: unknown, out: string[], label: string): string | undefined {
  if (value === null || value === undefined) return undefined
  if (typeof value === 'string') return void out.push(value)
  if (!isObjectRecord(value)) return `invalid ${label}`
  for (const [key, nested] of Object.entries(value)) {
    out.push(key)
    const err = collectOverrideTokens(nested, out, label)
    if (err) return err
  }
  return undefined
}

function parseJsonRecord(raw: string, label: string): Result<Record<string, unknown>> {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false, reason: `unreadable ${label}` }
  }
  return isObjectRecord(parsed)
    ? { ok: true, value: parsed }
    : { ok: false, reason: `invalid ${label}` }
}

function parseDeps(app: string, obj: Record<string, unknown>): Result<[string, string][]> {
  const depEntries: [string, string][] = []
  for (const key of DEP_SECTIONS) {
    const section = obj[key]
    if (section === undefined) continue
    if (!isObjectRecord(section))
      return { ok: false, reason: `invalid ${key} in ${app}/package.json` }
    for (const [depName, spec] of Object.entries(section)) {
      if (typeof spec !== 'string')
        return { ok: false, reason: `invalid dependency spec in ${app}/package.json` }
      depEntries.push([depName, spec])
    }
  }
  return { ok: true, value: depEntries }
}

function parseBundled(app: string, obj: Record<string, unknown>): Result<string[]> {
  const bundled: string[] = []
  for (const key of BUNDLED_SECTIONS) {
    const section = obj[key]
    if (section === undefined || typeof section === 'boolean') continue
    if (!Array.isArray(section) || section.some((item) => typeof item !== 'string'))
      return { ok: false, reason: `invalid ${key} in ${app}/package.json` }
    bundled.push(...(section as string[]))
  }
  return { ok: true, value: bundled }
}

function parseManifest(app: string, raw: string): Result<AppManifest> {
  const json = parseJsonRecord(raw, `manifest: ${app}/package.json`)
  if (!json.ok) return json
  const obj = json.value
  const name = obj.name
  if (name !== undefined && (typeof name !== 'string' || !name.trim()))
    return { ok: false, reason: `invalid package name: ${app}/package.json` }
  const deps = parseDeps(app, obj)
  if (!deps.ok) return deps
  const bundled = parseBundled(app, obj)
  if (!bundled.ok) return bundled
  const imports: string[] = []
  if (obj.imports !== undefined) {
    if (!isObjectRecord(obj.imports))
      return { ok: false, reason: `invalid imports in ${app}/package.json` }
    const err = collectValues(obj.imports, imports, `imports in ${app}/package.json`)
    if (err) return { ok: false, reason: err }
  }
  return { ok: true, value: { name, depEntries: deps.value, bundled: bundled.value, imports } }
}

export function loadAppManifests(
  root: string,
  head: string,
  apps: string[],
): Result<{ manifests: Map<string, AppManifest>; byName: Map<string, string> }> {
  const manifests = new Map<string, AppManifest>()
  const byName = new Map<string, string>()
  for (const app of apps) {
    let raw: string
    try {
      raw = gitBlob(root, head, `${app}/package.json`)
    } catch {
      return { ok: false, reason: `unreadable manifest: ${app}/package.json` }
    }
    const parsed = parseManifest(app, raw)
    if (!parsed.ok) return parsed
    if (parsed.value.name) {
      if (byName.has(parsed.value.name))
        return { ok: false, reason: `duplicate Product App package name: ${parsed.value.name}` }
      byName.set(parsed.value.name, app)
    }
    manifests.set(app, parsed.value)
  }
  return { ok: true, value: { manifests, byName } }
}

export function checkRootOverrides(
  root: string,
  head: string,
  matches: (token: string) => boolean,
): string | undefined {
  let raw: string
  try {
    raw = gitBlob(root, head, 'package.json')
  } catch {
    return undefined
  }
  const json = parseJsonRecord(raw, 'root package.json')
  if (!json.ok) return json.reason
  for (const key of OVERRIDE_SECTIONS) {
    const section = json.value[key]
    if (section === undefined) continue
    const tokens: string[] = []
    const err = collectOverrideTokens(section, tokens, `root ${key}`)
    if (err) return err
    if (tokens.some(matches)) return `root ${key} references Product App`
  }
  return undefined
}
