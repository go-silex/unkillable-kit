import { lstatSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { validateReleaseAgeExcludes } from '../check-release-age-excludes'
import { type Dict, names, parseJson, readText, record, splitId } from './input'

const policyFiles = ['config/kit/lock-policy.json', 'config/product/lock-policy.json'] as const
const scopeShape = /^@[\w.-]+$/
const sourceKey = (id: string, url: string, integrity: string) =>
  JSON.stringify([id, url, integrity])

export function registryUrl(value: string): string | undefined {
  if (!/^https?:\/\//i.test(value)) return undefined
  // Bun 1.4.5 npm.rs:256–334, 504–528, 566–584 scans the raw pathname
  // for slash/colon auth markers and trailing misspelt colon options before
  // stripping them. src/url/lib.rs:750–829 takes a raw slice without decoding.
  // Inspect before WHATWG URL parsing can collapse dot segments.
  const path = /^https?:\/\/[^/?#]*(\/[^?#]*)/i.exec(value)?.[1]
  if (path && /[:/](?:_authToken|_auth|username|_password)=|\/:[A-Za-z_][\w-]*=/.test(path)) {
    throw new Error('registry URL must not carry credentials or options in its path')
  }
  if (value.includes('${') || /[\s\\]/.test(value)) return undefined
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
  ageExcludes: Set<string>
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

function addPolicy(policy: Policy, config: Dict, file: string) {
  const product = file === policyFiles[1]
  const unknown = Object.keys(config).find(
    (key) =>
      !(
        ['sources', 'scopes', 'trustedDependencies'].includes(key) ||
        (product && key === 'minimumReleaseAgeExcludes')
      ),
  )
  if (unknown !== undefined) throw new Error(`unknown policy key ${JSON.stringify(unknown)}`)
  if (product && Object.hasOwn(config, 'minimumReleaseAgeExcludes')) {
    if (policy.repairFile !== policyFiles[1]) {
      throw new Error('Kit releases must set minimumReleaseAgeExcludes in bunfig.toml')
    }
    policy.ageExcludes = validateReleaseAgeExcludes(config.minimumReleaseAgeExcludes)
  }
  addSources(policy.sources, config.sources)
  addScopes(policy.scopes, config.scopes)
  const list = names(config.trustedDependencies, 'trustedDependencies')
  if (new Set(list).size !== list.length) throw new Error('duplicate trustedDependencies entry')
  for (const name of list) policy.trusted.add(name)
}

function readPolicy(read: (file: string) => string | undefined, repairFile: string): Policy {
  const policy: Policy = {
    sources: new Set(),
    scopes: new Map(),
    trusted: new Set(),
    ageExcludes: new Set(),
    repairFile,
  }
  for (const file of policyFiles) {
    try {
      const contents = read(file)
      if (contents === undefined) continue
      addPolicy(policy, record(parseJson(contents), 'policy'), file)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new Error(`${file} cannot be read: ${message}; fix the policy file`)
    }
  }
  return policy
}

export function lockPolicy(root: string): Policy {
  const isProduct = lstatSync(join(root, 'config/product/inheritance.json'), {
    throwIfNoEntry: false,
  })
  return readPolicy(
    (file) =>
      file === policyFiles[0] || lstatSync(join(root, file), { throwIfNoEntry: false })
        ? readText(root, file)
        : undefined,
    isProduct ? policyFiles[1] : policyFiles[0],
  )
}

export function historicalLockPolicy(read: (file: string) => string | undefined): Policy {
  const isProduct = read('config/product/inheritance.json') !== undefined
  return readPolicy(read, isProduct ? policyFiles[1] : policyFiles[0])
}

/** A tree without the Product inheritance marker is the Kit. */
export function isKitPolicy(policy: Policy): boolean {
  return policy.repairFile === policyFiles[0]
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

// Bun 1.4.5: PackageManager.rs:1326–1380 and 1911–1952 (lifecycle env and npmrc path);
// PackageManagerOptions.rs:708–715 and 915–1034 (cache, registry and verification);
// PackageManagerDirectories.rs:437–460 (cache); dotenv/env_loader.rs:327–402 (TLS and proxies).
// bun-usockets/src/crypto/root_certs.cpp:55–188 reads CA variables from the process;
// reserve those names too so checked-in files cannot configure a child install's trust.
// Dotenv keys are literal, with optional export, ASCII whitespace and '=' or ': ' (954–1017,
// 1284–1299). Scan conservatively rather than interpreting quoted values or substitutions.
const envSetting =
  /^[\t\v\f ]*(?:export[\t\v\f \r\n]+)?(BUN_CONFIG_[\w.-]*|NPM_CONFIG_[\w.-]*|BUN_INSTALL[\w.-]*|BUN_MANIFEST_CACHE|(?:HTTP|HTTPS|ALL|NO)_PROXY|NODE_TLS_REJECT_UNAUTHORIZED|NODE_EXTRA_CA_CERTS|NODE_USE_SYSTEM_CA|SSL_CERT_(?:FILE|DIR)|PATH|INIT_CWD)[\t\v\f \r\n]*(?:=|:[\t\v\f \r\n])/im

// Bun 1.4.5 src/ini/lib.rs:1397–1479 and 1533–1600 consumes registry, cache, CA,
// script, workspace-link and registry credential settings. Also reserve npm's
// transport and config-path equivalents, even when this version ignores them.
const npmrcSettings = new Set([
  'registry',
  'cache',
  'ca',
  'cafile',
  'strict-ssl',
  'userconfig',
  'globalconfig',
  'proxy',
  'http-proxy',
  'https-proxy',
  'all-proxy',
  'no-proxy',
  'noproxy',
  'ignore-scripts',
  'dry-run',
  'omit',
  'include',
  'link-workspace-packages',
])
const credentialSetting = /^\/\/([^/]+)(\/.*)?:(\w+)$/i
const plainIniKey = /^[A-Za-z0-9@/:._-]+$/
const plainCredentialTarget = /^(?:[A-Za-z0-9._-]+|\[[\da-fA-F:.]+\])(?::\d+)?$/
const plainCredentialPath = /^\/[A-Za-z0-9@/:._~%+-]*$/
const registryCredentials = new Set(['_auth', '_authtoken', '_password', 'username'])
const nonprinting = /(?!\t)\p{C}|\p{Zl}|\p{Zp}/u
const trimIni = (line: string) => line.replace(/^[ \t]+|[ \t]+$/g, '')

function credentialTargetListed(policy: Policy, authority: string, path: string): boolean {
  // Bun 1.4.5 ini/lib.rs:1184–1241 walks registry ancestors without a scheme.
  // PackageManagerOptions.rs:330–335, 1267–1271 fills HTTP scopes too, and
  // npm.rs:358–368 permits HTTP authorization. Tarball fallback's same_origin
  // compares scheme as well as host and effective port (PackageManagerOptions.rs:340–345).
  const target = `${authority.toLowerCase()}${path}`
  let listed = false
  for (const urls of policy.scopes.values()) {
    for (const url of urls) {
      const key = url.slice(url.indexOf('//') + 2)
      if (url.startsWith('http:')) {
        const { hostname, port, pathname } = new URL(url)
        if (key.startsWith(target) || (!port && `${hostname}:80${pathname}`.startsWith(target))) {
          throw new Error(
            `.npmrc: registry credentials require HTTPS; it would also apply to ${url}`,
          )
        }
      }
      if (key === target) listed = true
    }
  }
  return listed
}

function checkRegistryCredential(key: string, value: string, policy: Policy): boolean {
  const match = credentialSetting.exec(key)
  if (!match) return false
  const authority = match[1]!
  const path = match[2] ?? ''
  const kind = match[3]!.toLowerCase()
  const fileSetting = kind === 'certfile' || kind === 'keyfile'
  if (!(fileSetting || registryCredentials.has(kind))) return false
  if (registryCredentials.has(kind) && !path.endsWith('/')) {
    throw new Error('.npmrc: add the trailing / to the registry credential target')
  }
  if (!(plainCredentialTarget.test(authority) && plainCredentialPath.test(path))) {
    throw new Error(
      '.npmrc: registry credential target cannot be checked; use a plain registry URL',
    )
  }
  if (fileSetting) {
    throw new Error(`.npmrc: ${key} is not allowed; remove this install setting`)
  }
  if (/['";#\\]/.test(value)) {
    throw new Error(`.npmrc: ${key} needs a plain registry credential value`)
  }
  if (!credentialTargetListed(policy, authority, path)) {
    throw new Error(
      `.npmrc: ${key} is not allowed; use the exact registry from scopes in ${policy.repairFile}, omitting any default port, or remove the credential`,
    )
  }
  return true
}

function checkNpmrcSetting(source: string, lineNumber: number, policy: Policy) {
  // Bun splits on LF and drops one final CR (src/ini/lib.rs:199–216).
  const line = trimIni(source.endsWith('\r') ? source.slice(0, -1) : source)
  const cannotCheck = `.npmrc:${lineNumber} cannot be checked; use a plain key=value setting or remove the line`
  if (nonprinting.test(line)) throw new Error(cannotCheck)
  if (!line || line.startsWith('#') || line.startsWith(';')) return
  const match = /^([^=]+)=(.*)$/.exec(line)
  if (!match) throw new Error(cannotCheck)
  const key = trimIni(match[1]!)
  const rawValue = trimIni(match[2]!)
  if (rawValue.includes('\t')) throw new Error(cannotCheck)
  if (checkRegistryCredential(key, rawValue, policy)) return
  if (!plainIniKey.test(key)) throw new Error(cannotCheck)
  const lowerKey = key.toLowerCase()
  if (npmrcSettings.has(lowerKey)) {
    throw new Error(`.npmrc: ${key} is not allowed; remove this install setting`)
  }
  const scope = /^(@[\w.-]+):registry$/i.exec(key)?.[1]
  if (!scope) return
  const url = /[;#]/.test(rawValue) ? undefined : registryUrl(rawValue)
  if (!(url && policy.scopes.get(scope)?.has(url))) {
    throw new Error(
      `.npmrc: ${key} is not listed; add its registry to scopes in ${policy.repairFile} or remove it`,
    )
  }
}

export function checkNpmrc(text: string, policy: Policy) {
  for (const [index, line] of text.split('\n').entries()) checkNpmrcSetting(line, index + 1, policy)
}

// Union of all install modes in PackageManager.rs:2694–2700 and dotenv/env_loader.rs:38–48, 690–733.
const installEnvFile = /^\.env(?:\.(?:production|development|test))?(?:\.local)?$/

export function checkTreeSettings(root: string, policy: Policy) {
  for (const file of readdirSync(root).sort()) {
    const name = file.toLowerCase()
    if (name !== '.npmrc' && !installEnvFile.test(name)) continue
    let text: string
    try {
      text = readText(root, file)
    } catch {
      throw new Error(`${file} cannot be read; make it a readable root settings file or remove it`)
    }
    if (name === '.npmrc') {
      checkNpmrc(text, policy)
    } else {
      const key = envSetting.exec(text.replace(/^\uFEFF/, ''))?.[1]
      if (key) throw new Error(`${file}: ${key} is not allowed; remove this install setting`)
    }
  }
}
