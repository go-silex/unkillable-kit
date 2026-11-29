import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { readText } from './input'
import { object } from './metadata'
import type { Policy } from './policy'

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

function readNpmrc(root: string) {
  const scopeUrls = new Map<string, string>()
  const credentials = new Map<string, Credential>()
  // The offline check validates the plain npmrc syntax and exact policy targets first.
  if (!lstatSync(join(root, '.npmrc'), { throwIfNoEntry: false })) {
    return { scopeUrls, credentials }
  }
  for (const line of readText(root, '.npmrc').split('\n')) {
    const separator = line.indexOf('=')
    if (separator < 0) continue
    const key = line.slice(0, separator).trim()
    const value = line.slice(separator + 1).trim()
    const scope = /^(@[\w.-]+):registry$/.exec(key)?.[1]
    if (scope) {
      const url = new URL(value)
      const registry = `${url.origin}${url.pathname.replace(/\/+$/, '')}/`
      scopeUrls.set(scope, registry)
      continue
    }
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
  return { scopeUrls, credentials }
}

export function npmSettings(root: string, policy: Policy, env: NodeJS.ProcessEnv) {
  const { scopeUrls, credentials } = readNpmrc(root)
  return {
    registry(name: string, key: string) {
      const scope = name.slice(0, name.indexOf('/'))
      const urls = policy.scopes.get(scope)
      if (!urls) return { url: defaultRegistry }
      const url = scopeUrls.get(scope) ?? (urls.size === 1 ? urls.values().next().value : undefined)
      if (!(url && urls.has(url))) {
        throw new Error(
          `bun.lock packages[${JSON.stringify(key)}] registry is ambiguous; set ${scope}:registry in .npmrc`,
        )
      }
      const credential = credentials.get(url.slice(url.indexOf('//') + 2))
      return { url, ...authorizationFor(credential, env) }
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
