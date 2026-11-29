import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { readText } from './input'
import { object } from './metadata'
import { type Policy, registryUrl, scopeRegistryForUrl } from './policy'

const defaultRegistry = 'https://registry.npmjs.org/'
type Credential = { bearer?: string; basic?: string }

function authorizationFor(credential: Credential | undefined, env: NodeJS.ProcessEnv) {
  const bearer = credential?.bearer
  const basic = credential?.basic
  // Bun 1.4.5 npm.rs:363–366 uses the token first, then the literal Basic payload.
  const variable = (bearer && env[bearer] ? bearer : undefined) ?? basic ?? bearer
  const value = variable ? env[variable] : undefined
  const authorization = value ? `${variable === bearer ? 'Bearer' : 'Basic'} ${value}` : undefined
  return { variable, authorization }
}

// Bun 1.4.5 ini/lib.rs:1545–1552 and PackageManagerOptions.rs:289–300:
// exact scope from the root npmrc, falling back to the default registry.
export function scopedRegistries(npmrc: string) {
  const scopes = new Map<string, string>()
  for (const line of npmrc.split('\n')) {
    const match = /^[ \t]*(@[\w.-]+):registry[ \t]*=[ \t]*(.*)$/.exec(line.trimEnd())
    if (!match) continue
    const url = registryUrl(match[2]!)
    if (!url) throw new Error('.npmrc: cannot determine a scoped registry from its URL')
    scopes.set(match[1]!, url)
  }
  return scopes
}

export function effectiveRegistry(
  policy: Policy,
  scopes: Map<string, string>,
  name: string,
  url: string,
) {
  // bun.lock.rs:2452–2475: a nonempty URL overrides the configured registry's tarball URL.
  if (url) return scopeRegistryForUrl(policy, name, url)
  return scopes.get(name.slice(0, name.indexOf('/'))) ?? defaultRegistry
}

function npmCredentials(npmrc: string) {
  const credentials = new Map<string, Credential>()
  for (const line of npmrc.split('\n')) {
    const separator = line.indexOf('=')
    if (separator < 0) continue
    const key = line.slice(0, separator).trim()
    const value = line.slice(separator + 1).trim()
    const match = /^\/\/([^/]+)(\/.*\/|\/):(_authToken|_auth)$/i.exec(key)
    if (!match) continue
    const target = `${match[1]!.toLowerCase()}${match[2]}`
    const variable = /^\$\{([A-Za-z_][A-Za-z_0-9]*)\}$/.exec(value)?.[1]
    if (!variable) {
      throw new Error(`.npmrc: ${key} must use an environment variable, not a literal credential`)
    }
    const credential = credentials.get(target) ?? {}
    credential[match[3]!.toLowerCase() === '_authtoken' ? 'bearer' : 'basic'] = variable
    credentials.set(target, credential)
  }
  return credentials
}

export function npmSettings(root: string, policy: Policy, env: NodeJS.ProcessEnv) {
  const npmrc = lstatSync(join(root, '.npmrc'), { throwIfNoEntry: false })
    ? readText(root, '.npmrc')
    : ''
  const scopes = scopedRegistries(npmrc)
  const credentials = npmCredentials(npmrc)
  return {
    scopes,
    registry(name: string, tarball: string) {
      const url = effectiveRegistry(policy, scopes, name, tarball)
      if (!url) return
      return { url, ...authorizationFor(credentials.get(url.slice(url.indexOf('//') + 2)), env) }
    },
  }
}

export function releaseAge(root: string) {
  const disabled = { seconds: 0, excludes: new Set<string>() }
  if (!lstatSync(join(root, 'bunfig.toml'), { throwIfNoEntry: false })) return disabled
  try {
    const config = object(Bun.TOML.parse(readText(root, 'bunfig.toml')))
    const install = object(config?.install)
    const seconds = install?.minimumReleaseAge
    if (seconds === undefined || seconds === 0) return disabled
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) throw new Error()
    const raw = install?.minimumReleaseAgeExcludes
    if (raw !== undefined && !Array.isArray(raw)) throw new Error()
    return { seconds, excludes: new Set<string>(raw ?? []) }
  } catch {
    throw new Error(
      'bunfig.toml release age cannot be read; fix [install].minimumReleaseAge and minimumReleaseAgeExcludes',
    )
  }
}
