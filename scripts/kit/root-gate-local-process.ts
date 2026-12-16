import { execFileSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'

function command(pid: number): Buffer[] {
  const data = readFileSync(`/proc/${pid}/cmdline`)
  if (!data.length || data[data.length - 1] !== 0) throw new Error('incomplete command line')
  const args: Buffer[] = []
  for (let start = 0, end = data.indexOf(0); end !== -1; end = data.indexOf(0, start)) {
    args.push(data.subarray(start, end))
    start = end + 1
  }
  return args
}

export function verifiedPushUrl(
  root: string,
  remote: string,
  readDestination: (remote: string) => string | null,
): string {
  if (!/^[A-Za-z0-9._-]+$/.test(remote)) throw new Error('invalid remote name')
  const git = (...args: string[]) =>
    execFileSync('git', ['--no-replace-objects', ...args], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  const urls = git('remote', 'get-url', '--push', '--all', remote).replace(/\n$/, '').split('\n')
  if (urls.length !== 1 || !urls[0] || /[\r\n\0]/.test(urls[0]))
    throw new Error('ambiguous push URL')
  const pushUrl = urls[0]
  if (readDestination(remote) !== pushUrl)
    throw new Error('in-flight push destination unavailable or differs')
  const lookup = git('ls-remote', '--get-url', pushUrl).replace(/\n$/, '')
  if (/[\r\n\0]/.test(lookup) || lookup !== pushUrl) throw new Error('push URL rewrites on fetch')
  return pushUrl
}

function parentPid(pid: number): number {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
  const end = stat.lastIndexOf(')')
  if (end < 0) throw new Error('invalid process stat')
  const value = stat
    .slice(end + 1)
    .trim()
    .split(/\s+/)[1]
  if (!/^[0-9]+$/.test(value ?? '')) throw new Error('invalid parent PID')
  return Number(value)
}

function hookDestination(pid: number, remote: Buffer): string | null {
  const args = command(pid)
  const index = args.length === 3 ? 0 : args.length === 4 ? 1 : -1
  if (index < 0) return null
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const hook = decoder.decode(args[index])
  if (!((hook === 'pre-push' || hook.endsWith('/pre-push')) && args[index + 1].equals(remote)))
    return null
  const destination = decoder.decode(args[index + 2])
  if (!destination || /[\r\n\0]/.test(destination)) throw new Error('invalid destination')
  return destination
}

export function readGitPrePushDestination(remote: string): string | null {
  if (process.platform !== 'linux' || !process.getuid) return null
  try {
    const uid = process.getuid()
    const remoteBytes = Buffer.from(remote)
    for (let pid = process.ppid, hops = 0; pid > 1 && hops < 16; hops++) {
      if (statSync(`/proc/${pid}`).uid !== uid) return null
      const parent = parentPid(pid)
      if (
        parent > 1 &&
        statSync(`/proc/${parent}`).uid === uid &&
        readFileSync(`/proc/${parent}/comm`, 'utf8') === 'git\n'
      ) {
        const destination = hookDestination(pid, remoteBytes)
        if (destination !== null) return destination
      }
      pid = parent
    }
  } catch {
    return null
  }
  return null
}
