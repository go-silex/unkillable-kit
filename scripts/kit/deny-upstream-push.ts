#!/usr/bin/env bun
import { spawnSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

// Preserve Bash's POSIX space class (not JS trim, which includes nonbreaking spaces).
const locale = process.env.LC_ALL || process.env.LC_CTYPE || process.env.LANG
const space =
  !locale || locale === 'C' || locale === 'POSIX'
    ? '\\t-\\r '
    : '\\t-\\r \\u1680\\u2000-\\u2006\\u2008-\\u200a\\u2028\\u2029\\u205f\\u3000'
const padding = new RegExp(`^[${space}]+|[${space}]+$`, 'g')
const ownerRepoToken = new RegExp(`^[^${space}/]+/[^${space}/]+$`)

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

function ownerRepo(url: string): string | undefined {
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
  if (owner && repo) return `${owner}/${repo}`.replace(/[A-Z]/g, (letter) => letter.toLowerCase())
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

function* envSubstrings(value: string): Iterable<string> {
  // IFS=',' read -ra split only the first line and left backslashes literal.
  const [line = ''] = value.split('\n', 1)
  for (const field of line.split(',')) {
    if (/^-[neE]+$/.test(field)) continue // Legacy echo flags.
    const token = field.replace(padding, '')
    if (token) yield token
  }
}

function hasDeniedUrl(root: string, remoteUrl: string): boolean {
  const remoteId = ownerRepo(remoteUrl)
  const entries = [
    jsonSubstrings(join(root, 'config/kit/deny-upstream-remotes.json')),
    jsonSubstrings(join(root, 'docs/product/deny-upstream.json')),
    envSubstrings(process.env.DENY_UPSTREAM_URL_SUBSTRINGS ?? ''),
  ]
  for (const source of entries) {
    for (const entry of source) {
      const matches = ownerRepoToken.test(entry)
        ? remoteId !== undefined && remoteId === ownerRepo(entry)
        : remoteUrl.includes(entry)
      if (matches) return true
    }
  }
  return false
}

function main(remoteName = '', remoteUrl = ''): number {
  const git = spawnSync('git', ['rev-parse', '--show-toplevel'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  const root = git.stdout?.replace(/\n+$/, '') || resolve(import.meta.dir, '../..')
  // Without the Product marker, Kit maintainers may push to any remote.
  if (!isFile(join(root, 'config/product/inheritance.json'))) return 0
  if (remoteName !== 'upstream' && !hasDeniedUrl(root, remoteUrl)) return 0
  console.error(
    'deny-upstream-push: blocked push to denied parent/kit remote\n' +
      `  remote=${remoteName || '?'} url=${remoteUrl || '?'}\n` +
      '  Shared kit changes → land on a kit clone (push origin / contribute flow).\n' +
      '  Product repo → only: git push origin …\n' +
      '  Multi-hop: DENY_UPSTREAM_URL_SUBSTRINGS or docs/product/deny-upstream.json',
  )
  return 1
}

process.exitCode = main(process.argv[2], process.argv[3])
