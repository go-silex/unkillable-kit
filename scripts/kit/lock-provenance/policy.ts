import { lstatSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { type Dict, names, parseJson, readText, record, splitId } from './input'

const policyFiles = ['config/kit/lock-policy.json', 'config/product/lock-policy.json'] as const
const scopeShape = /^@[\w.-]+$/
const sourceKey = (id: string, url: string, integrity: string) =>
  JSON.stringify([id, url, integrity])

function registryUrl(value: string): string | undefined {
  if (!/^https?:\/\//i.test(value) || value.includes('${') || /[\s\\]/.test(value)) return undefined
  try {
    const url = new URL(value)
    if (url.username || url.password || url.search || url.hash) return undefined
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}/`
  } catch {
    return undefined
  }
}

export type Policy = {
  sources: Set<string>
  scopes: Map<string, Set<string>>
  trusted: Set<string>
  repairFile: string
}

function addSources(sources: Set<string>, value: unknown) {
  if (!Array.isArray(value)) throw new Error('sources must be an array')
  const seen = new Set<string>()
  for (const [index, item] of value.entries()) {
    const label = `sources[${index}]`
    const { id, url, integrity, ...extra } = record(item, label)
    if (Object.keys(extra).length !== 0) throw new Error(`${label} has unknown keys`)
    if (
      typeof id !== 'string' ||
      !splitId(id) ||
      typeof url !== 'string' ||
      typeof integrity !== 'string'
    ) {
      throw new Error(`${label} must contain a package id, URL and integrity strings`)
    }
    const key = sourceKey(id, url, integrity)
    if (seen.has(key)) throw new Error(`${label} is a duplicate sources entry`)
    seen.add(key)
    sources.add(key)
  }
}

function addScopes(scopes: Policy['scopes'], value: unknown) {
  for (const [scope, input] of Object.entries(record(value, 'scopes'))) {
    const url = typeof input === 'string' ? registryUrl(input) : undefined
    if (!(scopeShape.test(scope) && url)) throw new Error(`invalid scopes entry ${scope}`)
    const urls = scopes.get(scope)
    if (urls) urls.add(url)
    else scopes.set(scope, new Set([url]))
  }
}

function addPolicy(policy: Policy, config: Dict) {
  const unknown = Object.keys(config).find(
    (key) => !['sources', 'scopes', 'trustedDependencies'].includes(key),
  )
  if (unknown !== undefined) throw new Error(`unknown policy key ${JSON.stringify(unknown)}`)
  addSources(policy.sources, config.sources)
  addScopes(policy.scopes, config.scopes)
  const list = names(config.trustedDependencies, 'trustedDependencies')
  if (new Set(list).size !== list.length) throw new Error('duplicate trustedDependencies entry')
  for (const name of list) policy.trusted.add(name)
}

export function lockPolicy(root: string): Policy {
  const isProduct = lstatSync(join(root, 'config/product/inheritance.json'), {
    throwIfNoEntry: false,
  })
  const policy: Policy = {
    sources: new Set(),
    scopes: new Map(),
    trusted: new Set(),
    repairFile: isProduct ? policyFiles[1] : policyFiles[0],
  }
  for (const file of policyFiles) {
    try {
      if (file === policyFiles[1] && !lstatSync(join(root, file), { throwIfNoEntry: false }))
        continue
      addPolicy(policy, record(parseJson(readText(root, file)), 'policy'))
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new Error(`${file} cannot be read: ${message}; fix the policy file`)
    }
  }
  return policy
}

export function sourceListed(policy: Policy, id: string, url: string, integrity: string): boolean {
  return policy.sources.has(sourceKey(id, url, integrity))
}

export function scopeSourceListed(policy: Policy, name: string, url: string): boolean {
  const scope = name.slice(0, name.indexOf('/'))
  const registries = policy.scopes.get(scope)
  if (!registries) return false
  const canonical = registryUrl(url)
  if (!canonical) return false
  for (const base of registries) {
    if (url.startsWith(base) && canonical.startsWith(base)) return true
  }
  return false
}

// Bun 1.4.5 src/install/PackageManager/PackageManagerOptions.rs:934–955 (registry env).
// PackageManagerDirectories.rs:437–460: only these two cache paths read the dotenv loader;
// XDG_CACHE_HOME and HOME are read from the process, not from dotenv.
// src/dotenv/env_loader.rs:954–1017 and 1284–1299: keys are literal, whitespace may span
// lines, and both '=' and ':' followed by whitespace work after an optional UTF-8 BOM.
// Scan assignments conservatively without interpreting or expanding their values.
const envSetting =
  /^[\t\v\f ]*(?:export[\t\v\f ]+)?(BUN_CONFIG_REGISTRY|NPM_CONFIG_REGISTRY|BUN_INSTALL_CACHE_DIR|BUN_INSTALL)[\t\v\f \r\n]*(?:=|:[\t\v\f \r\n])/im

function settingToken(text: string): string {
  const value = text.trim()
  const quoted = /^("(?:[^"\\]|\\.)*"|'[^']*')\s*(?:[#;].*)?$/.exec(value)?.[1]
  if (quoted?.startsWith('"')) {
    try {
      return JSON.parse(quoted) as string
    } catch {
      return value
    }
  }
  if (quoted) return quoted.slice(1, -1)
  return value.replace(/\s*[#;].*$/, '').trimEnd()
}

function checkNpmrcSetting(line: string, policy: Policy) {
  const [, rawKey, rawValue] = /^\s*(?:export\s+)?([^=]+)=(.*)$/.exec(line.trimEnd()) ?? []
  if (!(rawKey && rawValue !== undefined)) return
  const key = settingToken(rawKey)
  const lowerKey = key.toLowerCase()
  // Bun 1.4.5 src/ini/lib.rs:1397–1410 (registry and cache) and 1533–1551 (scope registries).
  if (lowerKey === 'registry' || lowerKey === 'cache') {
    throw new Error(`.npmrc: ${key} is not allowed; remove this install setting`)
  }
  const scope = /^(@[\w.-]+):registry$/i.exec(key)?.[1]
  if (!scope) return
  const url = registryUrl(settingToken(rawValue))
  if (!(url && policy.scopes.get(scope)?.has(url))) {
    throw new Error(
      `.npmrc: ${key} is not listed; add its registry to scopes in ${policy.repairFile} or remove it`,
    )
  }
}

export function checkTreeSettings(root: string, policy: Policy) {
  for (const file of readdirSync(root).sort()) {
    if (file !== '.npmrc' && file !== '.env' && !file.startsWith('.env.')) continue
    let text: string
    try {
      text = readText(root, file)
    } catch {
      throw new Error(`${file} cannot be read; make it a readable root settings file or remove it`)
    }
    if (file === '.npmrc') {
      for (const line of text.split('\n')) checkNpmrcSetting(line, policy)
    } else {
      const key = envSetting.exec(text.replace(/^\uFEFF/, ''))?.[1]
      if (key) throw new Error(`${file}: ${key} is not allowed; remove this install setting`)
    }
  }
}
