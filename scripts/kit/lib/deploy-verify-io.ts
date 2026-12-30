/**
 * What Deploy verify and the Deploy gate read from outside (go-silex/unkillable-kit#215,
 * go-silex/unkillable-kit#1121): one health sample with `curl`, and the time `deploy/<branch>`
 * moved, with `gh api`. Answers are untrusted; no Cloudflare credential is involved.
 */
import { execFile } from 'node:child_process'
import { type Observation, readHealth, type SourceBranch } from './deploy-verify'

const MAX_BODY_BYTES = 64 * 1024

type ExecResult = { code: number; out: string; err: string }

function exec(cmd: string, args: string[], timeoutMs: number): Promise<ExecResult> {
  const { promise, resolve } = Promise.withResolvers<ExecResult>()
  execFile(
    cmd,
    args,
    { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 1024 * 1024 },
    (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0
      resolve({ code, out: stdout ?? '', err: stderr ?? '' })
    },
  )
  return promise
}

export async function ghJson(path: string, timeoutMs = 30_000): Promise<unknown> {
  const r = await exec('gh', ['api', path], timeoutMs)
  if (r.code !== 0) throw new Error(`gh api ${path} failed: ${r.err.trim() || r.out.trim()}`)
  return JSON.parse(r.out)
}

/** `value[key]` when `value` is an object that owns `key`, else undefined: untrusted JSON, no cast. */
export function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null && Object.hasOwn(value, key)
    ? Reflect.get(value, key)
    : undefined
}

/** One health request: https only, no redirect, no URL globbing, no ~/.curlrc, bounded time and size. */
export async function probe(url: string): Promise<Observation> {
  const r = await exec(
    'curl',
    [
      '--disable',
      '--globoff',
      '--silent',
      '--show-error',
      '--proto',
      '=https',
      '--max-time',
      '10',
      '--max-filesize',
      String(MAX_BODY_BYTES),
      '--header',
      'Accept: application/json',
      '--header',
      'Cache-Control: no-cache',
      '--user-agent',
      'kit-deploy-verify',
      '--output',
      '-',
      '--write-out',
      '\n%{http_code}',
      '--url',
      url,
    ],
    20_000,
  )
  if (r.code !== 0) {
    const reason = r.err.trim().split('\n')[0] || 'no answer'
    return { kind: 'unreachable', detail: `curl exit ${r.code}: ${reason}` }
  }
  const cut = r.out.lastIndexOf('\n')
  const status = Number(r.out.slice(cut + 1))
  if (cut < 0 || !Number.isInteger(status)) return { kind: 'unreachable', detail: 'no HTTP status' }
  return readHealth(status, r.out.slice(0, cut))
}

/** When deploy/<branch> moved to `sha`, from the branch activity; null when unknown. */
export async function promotedAt(
  repo: string,
  branch: SourceBranch,
  sha: string,
  log: (line: string) => void,
): Promise<Date | null> {
  try {
    const events = await ghJson(`repos/${repo}/activity?ref=refs/heads/deploy/${branch}&per_page=1`)
    const last: unknown = Array.isArray(events) ? events[0] : undefined
    const timestamp = field(last, 'timestamp')
    if (field(last, 'after') !== sha || typeof timestamp !== 'string') return null
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(timestamp)) return null
    const at = new Date(timestamp)
    return Number.isNaN(at.getTime()) ? null : at
  } catch (error) {
    log(`deploy-verify: cannot read the activity of deploy/${branch} (${String(error)})`)
    return null
  }
}
