#!/usr/bin/env bun
import { spawnSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { validArgv, validEnvPath } from './lib/physical-path'

const denyEnvName = 'DENY_UPSTREAM_URL_SUBSTRINGS'

// Deny under either POSIX space interpretation, regardless of the inherited locale.
const interpretations = [
  '\\t-\\r ',
  '\\t-\\r \\u1680\\u2000-\\u2006\\u2008-\\u200a\\u2028\\u2029\\u205f\\u3000',
].map((space) => ({
  padding: new RegExp(`^[${space}]+|[${space}]+$`, 'g'),
  ownerRepoToken: new RegExp(`^[^${space}/]+/[^${space}/]+$`),
}))

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

function after(value: string, delimiter: string): string {
  const index = value.indexOf(delimiter)
  return index === -1 ? value : value.slice(index + delimiter.length)
}

function ownerRepo(url: string, padding: RegExp): string | undefined {
  let path = url.replace(padding, '').split(/[?#]/, 1)[0] ?? ''
  if (path.endsWith('/')) path = path.slice(0, -1)
  if (path.endsWith('.git')) path = path.slice(0, -4)
  if (path.startsWith('ssh://')) {
    path = after(after(path.slice(6), '@'), '/')
  } else if (path.startsWith('http://') || path.startsWith('https://')) {
    path = after(after(path, '://'), '/')
  } else if (!path.includes('://')) {
    path = after(path, ':')
  }
  const [owner, repo] = (path.startsWith('/') ? path.slice(1) : path).split('/', 2)
  if (owner && repo) {
    // Bash lowercased each component in its own command substitution.
    return `${owner.replace(/\n+$/, '')}/${repo.replace(/\n+$/, '')}`.replace(/[A-Z]/g, (letter) =>
      letter.toLowerCase(),
    )
  }
}

function* jsonSubstrings(path: string): Iterable<string> {
  if (!isFile(path)) return
  let data: { urlSubstrings?: unknown } | null
  try {
    data = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return // The old JSON reader's stderr was suppressed; malformed files are ignored.
  }
  if (!Array.isArray(data?.urlSubstrings)) return
  for (const entry of data.urlSubstrings) {
    if (typeof entry !== 'string') continue
    // The legacy reader emitted trimmed entries one line at a time into Bash read -r.
    for (const line of entry.trim().split('\n')) {
      const token = line.replaceAll('\0', '')
      if (token) yield token
    }
  }
}

function* envFields(value: string): Iterable<string> {
  // IFS=',' read -ra split only the first line and left backslashes literal.
  const [line = ''] = value.split('\n', 1)
  for (const field of line.split(',')) {
    if (/^-[neE]+$/.test(field)) continue // Legacy echo flags.
    yield field
  }
}

function hasDeniedUrl(root: string, remoteUrl: string, envValue: string): boolean {
  const matchers = interpretations.map(({ padding, ownerRepoToken }) => ({
    padding,
    ownerRepoToken,
    remoteId: ownerRepo(remoteUrl, padding),
  }))
  function matches(entry: string, trim: boolean): boolean {
    return matchers.some(({ padding, ownerRepoToken, remoteId }) => {
      const token = trim ? entry.replace(padding, '') : entry
      if (!token) return false
      return ownerRepoToken.test(token)
        ? remoteId !== undefined && remoteId === ownerRepo(token, padding)
        : remoteUrl.includes(token)
    })
  }
  const policies = [
    jsonSubstrings(join(root, 'config/kit/deny-upstream-remotes.json')),
    jsonSubstrings(join(root, 'docs/product/deny-upstream.json')),
  ]
  for (const policy of policies) {
    for (const entry of policy) if (matches(entry, false)) return true
  }
  for (const field of envFields(envValue)) {
    if (matches(field, true)) return true
  }
  return false
}

function invalidUtf8(input: string): 1 {
  console.error(`deny-upstream-push: blocked push: ${input} is not valid UTF-8`)
  return 1
}

function main(): number {
  const git = spawnSync('git', ['rev-parse', '--show-toplevel'], {
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  let gitRoot = ''
  try {
    if (git.stdout) gitRoot = new TextDecoder('utf-8', { fatal: true }).decode(git.stdout)
  } catch {
    return invalidUtf8('Git root')
  }
  const root = gitRoot.replace(/\n+$/, '') || resolve(import.meta.dir, '../..')
  // Without the Product marker, Kit maintainers may push to any remote.
  if (!isFile(join(root, 'config/product/inheritance.json'))) return 0
  if (!validArgv(2)) return invalidUtf8('remote name')
  if (!validArgv(3)) return invalidUtf8('remote URL')
  const [, , remoteName = '', remoteUrl = ''] = process.argv
  if (remoteName !== 'upstream') {
    const envValue = process.env[denyEnvName] ?? ''
    if (!validEnvPath(denyEnvName, envValue)) return invalidUtf8(denyEnvName)
    if (!hasDeniedUrl(root, remoteUrl, envValue)) return 0
  }
  console.error(
    'deny-upstream-push: blocked push to denied parent/kit remote\n' +
      `  remote=${remoteName || '?'} url=${remoteUrl || '?'}\n` +
      '  Shared kit changes → land on a kit clone (push origin / contribute flow).\n' +
      '  Product repo → only: git push origin …\n' +
      '  Multi-hop: DENY_UPSTREAM_URL_SUBSTRINGS or docs/product/deny-upstream.json',
  )
  return 1
}

process.exitCode = main()
