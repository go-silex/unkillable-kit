import { parseJsoncStrict } from '../lib/jsonc-strict'
import { type Git, resolveBase } from './base'
import { type Dict, readText, record, splitId, version } from './input'
import {
  canonical,
  manifestInfo,
  object,
  parentPath,
  peerPlaced,
  registryIntegrity,
} from './metadata'
import { lockPolicy, type Policy, sourceListed } from './policy'
import { npmSettings, releaseAge } from './registry-settings'

type Fetch = (url: string, init: RequestInit) => Promise<Response>
type Row = { key: string; id: string; url: string; spec: string; info: Dict; integrity: string }
type Registry = { url: string; authorization?: string; variable?: string }

function refuse(row: Row, field: string, problem: string): never {
  throw new Error(`bun.lock packages[${JSON.stringify(row.key)}] ${field}: ${problem}`)
}

function listed(row: Row): never {
  return refuse(row, 'version', `the registry does not list ${row.id}; regenerate bun.lock`)
}

async function requestPackument(url: string, registry: Registry, fetch: Fetch) {
  try {
    const headers = new Headers({ Accept: 'application/json' })
    if (registry.authorization) headers.set('Authorization', registry.authorization)
    const response = await fetch(url, {
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    })
    if (response.ok) return { document: object(await response.json()) }
    await response.body?.cancel().catch(() => {})
    return { status: response.status }
  } catch {
    // A transport diagnostic may contain request secrets. Do not print it.
    return {}
  }
}

function registryFailure(name: string, status: number | undefined, variable: string | undefined) {
  if (status === undefined) {
    return `the registry could not be reached or did not return a packument for ${name}`
  }
  const auth =
    (status === 401 || status === 403) && variable
      ? `; check the environment variable ${variable}`
      : ''
  return `the registry answered ${status} for ${name}${auth}`
}

async function getPackument(name: string, row: Row, registry: Registry, fetch: Fetch) {
  const url = `${registry.url}${name.replace('/', '%2f')}`
  let result = await requestPackument(url, registry, fetch)
  const { status } = result
  if (
    !result.document &&
    (status === undefined || status === 429 || (status >= 500 && status < 600))
  ) {
    await Bun.sleep(150)
    result = await requestPackument(url, registry, fetch)
  }
  if (result.document) return result.document
  if (result.status === 404) listed(row)
  return refuse(
    row,
    'registry',
    `${registryFailure(name, result.status, registry.variable)}; rerun with network access`,
  )
}

function checkVersion(row: Row, packument: Dict) {
  const versions = object(packument.versions)
  const manifest = versions && Object.hasOwn(versions, row.spec) && object(versions[row.spec])
  if (!manifest) listed(row)
  if (
    typeof manifest.name !== 'string' ||
    typeof manifest.version !== 'string' ||
    `${manifest.name}@${manifest.version}` !== row.id
  ) {
    refuse(
      row,
      'name/version',
      'registry version document does not match the locked id; regenerate bun.lock',
    )
  }
  const dist = object(manifest.dist)
  if (registryIntegrity(dist) !== row.integrity) {
    refuse(row, 'integrity', 'does not match the registry; regenerate bun.lock')
  }
  if (row.url && row.url !== dist?.tarball) {
    refuse(row, 'tarball URL', 'does not match the registry; regenerate bun.lock')
  }
  return manifest
}

function checkMetadata(row: Row, packument: Dict, packages: Dict) {
  const manifest = checkVersion(row, packument)
  const expected = manifestInfo(manifest, (peer) => peerPlaced(packages, row.key, peer))
  // Bun 1.4.5 lockfile/Package.rs:738–744, 783–797 and bun.lock.rs:820–848, 1040–1042:
  // a bundled npm row retains its registry metadata and integrity; its edge adds the marker.
  if (row.info.bundled === true && Array.isArray(packages[parentPath(row.key)])) {
    expected.bundled = true
  }
  // Older locks may omit these fields. Bun 1.4.5 bun.lock.rs:2602–2609 leaves
  // their defaults: no libc filter for optional packages (resolver_hooks.rs:882–894)
  // and no blocked-script notice, not permission to run scripts (PackageInstaller.rs:2484–2513).
  // Require the registry value when either field is recorded.
  for (const field of ['libc', 'hasInstallScript']) {
    if (!Object.hasOwn(row.info, field)) delete expected[field]
  }
  for (const field of new Set([...Object.keys(expected), ...Object.keys(row.info)])) {
    if (
      Object.hasOwn(expected, field) !== Object.hasOwn(row.info, field) ||
      canonical(expected[field]) !== canonical(row.info[field])
    ) {
      refuse(row, `info.${field}`, 'does not match the registry; regenerate bun.lock')
    }
  }
}

function checkReleaseAge(row: Row, packument: Dict, cutoff: number) {
  const published = object(packument.time)?.[row.spec]
  const time = typeof published === 'string' ? Date.parse(published) : NaN
  const repair =
    'wait until the version is old enough, or list it in minimumReleaseAgeExcludes with a reason'
  if (!Number.isFinite(time))
    refuse(row, 'release age', `the registry has no valid time for ${row.id}; ${repair}`)
  // Bun 1.4.5 npm.rs:1952–1958: only timestamps strictly newer than the cutoff are too young.
  if (time > cutoff)
    refuse(row, 'release age', `${row.id} is younger than minimumReleaseAge; ${repair}`)
}

function changedRegistryRows(packages: Dict, knownRows: Set<string>, policy: Policy) {
  const groups = new Map<string, Row[]>()
  let checked = 0
  for (const [key, tuple] of Object.entries(packages)) {
    if (!Array.isArray(tuple) || tuple.length !== 4) continue
    const [id, url, info, integrity] = tuple as [string, string, Dict, string]
    const parsed = splitId(id)
    if (!(parsed && version.test(parsed.spec))) continue
    if (sourceListed(policy, id, url, integrity)) continue
    if (knownRows.has(canonical(tuple))) continue
    const row = { key, id, url, info, integrity, spec: parsed.spec }
    const group = groups.get(parsed.name)
    if (group) group.push(row)
    else groups.set(parsed.name, [row])
    checked++
  }
  return { groups, checked }
}

type Options = { env?: NodeJS.ProcessEnv; git?: Git; now?: () => number; fetch?: Fetch }

/** Verify registry rows after the offline check has validated the lock and policy. */
export async function checkRegistry(root: string, all: boolean, options: Options = {}) {
  const { env = process.env, now = Date.now } = options
  const base = resolveBase(root, all, env, options.git)
  const lock = record(parseJsoncStrict(readText(root, 'bun.lock')), 'bun.lock')
  const packages = record(lock.packages, 'bun.lock packages')
  const policy = lockPolicy(root)
  const npm = npmSettings(root, policy, env)
  const knownIds = new Set<string>()
  const knownRows = new Set<string>()
  for (const row of Object.values(base.packages ?? {})) {
    if (!Array.isArray(row) || typeof row[0] !== 'string') continue
    knownIds.add(row[0])
    if (row.length === 4) knownRows.add(canonical(row))
  }
  const { groups, checked } = changedRegistryRows(packages, knownRows, policy)
  let requests = 0
  if (!checked) return { base: base.label, checked, requests }
  const { seconds, excludes } = releaseAge(root)
  const cutoff = now() - seconds * 1000
  const fetcher = options.fetch ?? globalThis.fetch
  const fetch: Fetch = (url, init) => {
    requests++
    return fetcher(url, init)
  }
  const queue = groups.entries()
  let failure: unknown
  async function verifyGroup(name: string, rows: Row[]) {
    const row = rows[0]!
    const packument = await getPackument(name, row, npm.registry(name, row.key), fetch)
    if (failure) return
    for (const row of rows) {
      checkMetadata(row, packument, packages)
      if (seconds && !knownIds.has(row.id) && !excludes.has(row.id)) {
        checkReleaseAge(row, packument, cutoff)
      }
    }
  }
  async function worker() {
    while (!failure) {
      const next = queue.next()
      if (next.done) return
      const [name, rows] = next.value
      try {
        await verifyGroup(name, rows)
      } catch (error) {
        failure ??= error
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(8, groups.size) }, worker))
  if (failure instanceof Error && !base.packages) {
    throw new Error(`${failure.message} (base: ${base.label})`)
  }
  if (failure) throw failure
  return { base: base.label, checked, requests }
}
