import { parseJsoncStrict } from '../lib/jsonc-strict'
import { resolveBase } from './base'
import type { Git } from './git-base'
import { type Dict, readText, record } from './input'
import {
  canonical,
  dependencyName,
  manifestInfo,
  object,
  parentBundles,
  parentPath,
  peerPlaced,
  registryIntegrity,
  validUnresolved,
} from './metadata'
import { isKitPolicy, lockPolicy } from './policy'
import { npmSettings } from './registry-settings'
import { ageSelection, releaseAge } from './release-age'
import { type Registry, type Row, registryRows } from './selection'

type Fetch = (url: string, init: RequestInit) => Promise<Response>

function refuse(row: Row, field: string, problem: string): never {
  throw new Error(`bun.lock packages[${JSON.stringify(row.key)}] ${field}: ${problem}`)
}

function listed(row: Row): never {
  return refuse(row, 'version', `the registry does not list ${row.id}; regenerate bun.lock`)
}

async function requestPackument(url: string, registry: Registry, fetch: Fetch) {
  try {
    const headers = new Headers({ Accept: 'application/json' })
    if (registry.authorization && url.startsWith('https://')) {
      headers.set('Authorization', registry.authorization)
    }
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
  const url = `${registry.url}${name.replaceAll('/', '%2f')}`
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
  const integrity = registryIntegrity(dist)
  if (!integrity || integrity !== row.integrity) {
    refuse(row, 'integrity', 'does not match the registry; regenerate bun.lock')
  }
  if (row.url && row.url !== dist?.tarball) {
    refuse(row, 'tarball URL', 'does not match the registry; regenerate bun.lock')
  }
  return manifest
}

function checkMetadata(
  row: Row,
  manifest: Dict,
  packages: Dict,
  placedNames: Set<string>,
  allowLegacyFields: boolean,
) {
  const expected = manifestInfo(manifest, (peer) => peerPlaced(packages, row.key, peer))
  if (Object.hasOwn(row.info, 'unresolved')) {
    if (!validUnresolved(row.info.unresolved, expected.optionalDependencies, placedNames)) {
      refuse(
        row,
        'info.unresolved',
        'must list declared, placed optional dependencies; regenerate bun.lock',
      )
    }
    expected.unresolved = row.info.unresolved
  }
  // Bun 1.4.5 bun.lock.rs:2602–2609 leaves old rows' defaults: no libc filter
  // (resolver_hooks.rs:882–894) and no blocked-script notice, not script permission
  // (PackageInstaller.rs:2484–2513). With a known base, only old IDs get this allowance;
  // the Kit gets none (checkRegistry).
  for (const field of ['libc', 'hasInstallScript']) {
    if (allowLegacyFields && !Object.hasOwn(row.info, field)) delete expected[field]
  }
  for (const field of new Set([...Object.keys(expected), ...Object.keys(row.info)])) {
    if (
      field !== 'bundled' &&
      (Object.hasOwn(expected, field) !== Object.hasOwn(row.info, field) ||
        canonical(expected[field]) !== canonical(row.info[field]))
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

function checkBundle(row: Row, parentManifest: Dict | undefined) {
  // Bun 1.4.5 bun.lock.rs:2325–2357, 3463–3484 and resolver_hooks.rs:269–272:
  // only a direct bundled edge changes install placement, not the bundle's transitive rows.
  const bundled =
    parentManifest !== undefined && parentBundles(parentManifest, dependencyName(row.key))
  if (bundled ? row.info.bundled !== true : Object.hasOwn(row.info, 'bundled')) {
    refuse(row, 'info.bundled', 'does not match the registry; regenerate bun.lock')
  }
}

type Task = { row: Row; verify: boolean; keepManifest: boolean; checkAge: boolean }

function registryTasks(
  changed: Row[],
  bundles: Row[],
  rows: Map<string, Row>,
  needsAgeCheck: (id: string, verify: boolean) => boolean,
) {
  const tasks = new Map<string, Task>()
  function taskFor(row: Row) {
    let task = tasks.get(row.key)
    if (!task) {
      task = { row, verify: false, keepManifest: false, checkAge: false }
      tasks.set(row.key, task)
    }
    return task
  }
  for (const row of changed) taskFor(row).verify = true
  for (const row of rows.values()) {
    if (needsAgeCheck(row.id, tasks.get(row.key)?.verify === true)) taskFor(row).checkAge = true
  }
  for (const row of bundles) {
    const parent = rows.get(parentPath(row.key))
    if (!parent) {
      checkBundle(row, undefined)
      continue
    }
    taskFor(parent).keepManifest = true
  }
  const groups = new Map<string, Task[]>()
  for (const task of tasks.values()) {
    const { row } = task
    const key = `${row.registry.url}${row.name}`
    const group = groups.get(key)
    if (group) group.push(task)
    else groups.set(key, [task])
  }
  return groups
}

function checkAppliedExtensions(changed: Row[], extensions: unknown) {
  const applied = object(extensions)
  if (!applied) return
  // Bun 1.4.5 package_extensions.rs:330–347, 685–695 and dedupe.rs:385–398:
  // the lock records the applied extension under the exact npm name@version.
  for (const row of changed) {
    if (Object.hasOwn(applied, row.id)) {
      refuse(
        row,
        'packageExtensions',
        'an extended row cannot be verified against the registry; ' +
          `remove the rule for ${row.name} or keep the row unchanged`,
      )
    }
  }
}

type Options = { env?: NodeJS.ProcessEnv; git?: Git; now?: () => number; fetch?: Fetch }

/** Verify registry rows after the offline check has validated the lock and policy. */
export async function checkRegistry(root: string, all: boolean, options: Options = {}) {
  const { env = process.env, now = Date.now } = options
  const base = resolveBase(root, all, env, options.git)
  const lock = record(parseJsoncStrict(readText(root, 'bun.lock')), 'bun.lock')
  const packages = record(lock.packages, 'bun.lock packages')
  const policy = lockPolicy(root)
  const npm = npmSettings(root, env)
  const { rows, changed, bundles, knownIds } = registryRows(packages, base, policy, npm)
  const checked = changed.length
  let requests = 0
  const headAge = releaseAge(root, policy.ageExcludes)
  const groups = registryTasks(changed, bundles, rows, ageSelection(headAge, base.age))
  if (!groups.size) return { base: base.label, checked, requests }
  checkAppliedExtensions(changed, lock.packageExtensions)
  const placedNames = new Set(Object.keys(packages).map(dependencyName))
  const parents = new Map<string, Dict>()
  const cutoff = now() - headAge.seconds * 1000
  const fetcher = options.fetch ?? globalThis.fetch
  const fetch: Fetch = (url, init) => {
    requests++
    return fetcher(url, init)
  }
  const queue = groups.values()
  let failure: unknown
  // A Product takes Kit rows as new IDs, and Bun 1.4.2 drops both fields from every row
  // it rewrites: the Kit lock must carry them whatever its base.
  const kit = isKitPolicy(policy)
  function verifyTask({ row, verify, keepManifest, checkAge }: Task, packument: Dict) {
    if (verify || keepManifest) {
      const manifest = checkVersion(row, packument)
      if (keepManifest) parents.set(row.key, manifest)
      if (verify) {
        const legacy = !kit && (!base.packages || knownIds.has(row.id))
        checkMetadata(row, manifest, packages, placedNames, legacy)
      }
    }
    if (checkAge) checkReleaseAge(row, packument, cutoff)
  }
  async function verifyGroup(tasks: Task[]) {
    const { row } = tasks[0]!
    const packument = await getPackument(row.name, row, row.registry, fetch)
    if (failure) return
    for (const task of tasks) verifyTask(task, packument)
  }
  async function worker() {
    while (!failure) {
      const next = queue.next()
      if (next.done) return
      const tasks = next.value
      try {
        await verifyGroup(tasks)
      } catch (error) {
        failure ??= error
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(8, groups.size) }, worker))
  if (!failure) {
    try {
      for (const row of bundles) checkBundle(row, parents.get(parentPath(row.key)))
    } catch (error) {
      failure = error
    }
  }
  if (failure instanceof Error && !base.packages) {
    throw new Error(`${failure.message} (base: ${base.label})`)
  }
  if (failure) throw failure
  return { base: base.label, checked, requests }
}
