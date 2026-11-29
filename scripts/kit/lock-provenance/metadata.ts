import type { Dict } from './input'

export function object(value: unknown): Dict | undefined {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value as Dict
}

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  const data = object(value)
  if (!data) return JSON.stringify(value)
  return `{${Object.keys(data)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(data[key])}`)
    .join(',')}}`
}

// Bun 1.4.5 npm.rs:3043–3057 and integrity.rs:54–94, 245–265.
export function registryIntegrity(dist: Dict | undefined): string | undefined {
  if (typeof dist?.integrity === 'string' && dist.integrity) return dist.integrity
  if (typeof dist?.shasum !== 'string') return
  const hex = dist.shasum.slice(0, 40)
  if (hex.length % 2 === 0 && /^[\da-f]+$/i.test(hex))
    return `sha1-${Buffer.from(hex.padEnd(40, '0'), 'hex').toString('base64')}`
}

// Bun 1.4.5 resolver_hooks.rs:613–729, 847–850, 904, 961–965; npm.rs:849–865.
const os = ['aix', 'linux', 'sunos', 'win32', 'darwin', 'android', 'freebsd', 'openbsd']
const cpu = [
  'arm',
  'ppc',
  'x32',
  'x64',
  'ia32',
  'mips',
  's390',
  'arm64',
  'ppc64',
  's390x',
  'mipsel',
]

function platformSets(value: unknown, names: string[]) {
  const add = new Set<string>()
  const remove = new Set<string>()
  let any = false
  let unrecognized = false
  for (const entry of Array.isArray(value) ? value : [value]) {
    if (typeof entry !== 'string' || !entry) continue
    if (entry === 'any') {
      any = true
      continue
    }
    const negative = entry.startsWith('!')
    const name = negative ? entry.slice(1) : entry
    if (!names.includes(name)) {
      unrecognized ||= !negative
      continue
    }
    const set = negative ? remove : add
    set.add(name)
    any = false
    unrecognized = false
  }
  return { add, remove, any, unrecognized }
}

function platform(value: unknown, names: string[]) {
  const { add, remove, any, unrecognized } = platformSets(value, names)
  const includeAll = any || !add.size
  if (includeAll && !(any || remove.size) && unrecognized) return []
  return names.filter((name) => (includeAll || add.has(name)) && !remove.has(name))
}

function platformJson(chosen: string[], names: string[]) {
  if (chosen.length === names.length) return
  if (!chosen.length) return 'none'
  const values =
    names.length - chosen.length > chosen.length
      ? chosen
      : names.filter((name) => !chosen.includes(name)).map((name) => `!${name}`)
  return values.length === 1 ? values[0] : values
}

// Bun 1.4.5 npm.rs:2901–3015, bin.rs:279–336 and bun.lock.rs:1066–1082.
function binInfo(manifest: Dict, info: Dict) {
  const bin = manifest.bin
  if (typeof bin === 'string' && bin) info.bin = bin
  else if (object(bin)) {
    const entries = Object.entries(object(bin)!).filter(([, path]) => typeof path === 'string')
    if (entries.length) info.bin = Object.fromEntries(entries)
  } else {
    const dir = object(manifest.directories)?.bin
    if (typeof dir === 'string' && dir) info.binDir = dir
  }
}

function dependencyMap(value: unknown) {
  return new Map(
    Object.entries(object(value) ?? {}).flatMap(([name, spec]) =>
      name && typeof spec === 'string' ? [[name, spec] as const] : [],
    ),
  )
}

// Bun 1.4.5 lockfile/Package.rs:583–599, 668–797; npm.rs:3085–3232;
// bun.lock.rs:710–716, 930–1088 uses the same npm info writer in v1/v2.
function dependencyInfo(manifest: Dict, isPeerPlaced: (name: string) => boolean, info: Dict) {
  const dependencies = dependencyMap(manifest.dependencies)
  const optional = dependencyMap(manifest.optionalDependencies)
  const peers = dependencyMap(manifest.peerDependencies)
  const meta = object(manifest.peerDependenciesMeta) ?? {}
  for (const [name, flags] of Object.entries(meta)) {
    if (object(flags)?.optional === true && !peers.has(name)) peers.set(name, '*')
  }
  for (const name of optional.keys()) dependencies.delete(name)
  for (const name of peers.keys()) {
    if (dependencies.has(name) || optional.has(name)) peers.delete(name)
  }
  for (const [field, map] of [
    ['dependencies', dependencies],
    ['optionalDependencies', optional],
    ['peerDependencies', peers],
  ] as const) {
    if (map.size) info[field] = Object.fromEntries(map)
  }
  const optionalPeers = [...peers.keys()]
    .filter(
      (name) => name === 'bun' || object(meta[name])?.optional === true || !isPeerPlaced(name),
    )
    .sort()
  if (optionalPeers.length) info.optionalPeers = optionalPeers
}

export function manifestInfo(manifest: Dict, isPeerPlaced: (name: string) => boolean): Dict {
  const info: Dict = {}
  dependencyInfo(manifest, isPeerPlaced, info)

  const osInfo = platformJson(platform(manifest.os, os), os)
  if (osInfo !== undefined) info.os = osInfo
  const cpuInfo = platformJson(platform(manifest.cpu, cpu), cpu)
  if (cpuInfo !== undefined) info.cpu = cpuInfo
  const libc = platform(manifest.libc, ['musl', 'glibc'])
  if (libc.length === 1) info.libc = libc[0]

  // npm.rs:2874–2890 derives the install-script bit from a full packument's scripts.
  const scripts = object(manifest.scripts)
  if (
    typeof manifest.hasInstallScript === 'boolean'
      ? manifest.hasInstallScript
      : ['preinstall', 'install', 'postinstall'].some(
          (name) => typeof scripts?.[name] === 'string' && scripts[name] !== '',
        )
  ) {
    info.hasInstallScript = true
  }
  binInfo(manifest, info)
  return info
}

export function parentPath(key: string): string {
  const basename = /(?:^|\/)(?:@[^/]+\/)?[^/]+$/.exec(key)
  return key.slice(0, basename?.index ?? 0)
}

export function peerPlaced(packages: Dict, key: string, peer: string): boolean {
  let prefix = key
  while (prefix) {
    const value = packages[`${prefix}/${peer}`]
    if (Array.isArray(value)) return true
    prefix = parentPath(prefix)
  }
  return Array.isArray(packages[peer])
}
