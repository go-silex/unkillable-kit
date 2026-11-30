#!/usr/bin/env bun
import { accessSync, constants, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { kitAppNames } from './lib/kit-apps'
import { decodePath, originalEnvPath } from './lib/physical-path'

// Product-domain tokens are prohibited across Packages and Kit Apps.
const banned = [
  'share/\\{slug\\}',
  'share_publish',
  'private_key_product',
  'apps/share-',
  'shlink',
  's\\.example\\.com',
  'share\\.example\\.com',
  'private_acl',
  'SLUG_EXISTS',
  'share-mcp',
]
const zones = 'config/kit/zero-edit-zones.json'
const excludedDirs = ['.git', 'node_modules', 'dist', '.wrangler']
const rgArgs = ['-n', '--hidden', ...excludedDirs.flatMap((dir) => ['--glob', `!**/${dir}/**`])]
const grepArgs = ['-RInE', ...excludedDirs.map((dir) => `--exclude-dir=${dir}`)]

function stat(path: string) {
  try {
    return statSync(path)
  } catch {}
}

function pathEntries(): (string | Buffer)[] {
  // Bash initializes PATH when unset and searches the scan root for empty entries.
  const path = process.env.PATH ?? '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'
  if (!path.includes('\uFFFD')) return path.split(':')
  const original = originalEnvPath('PATH')
  if (!original || original.toString('utf8') !== path)
    throw new Error('cannot recover original PATH bytes')
  return original
    .toString('latin1')
    .split(':')
    .map((entry, index) => {
      const bytes = Buffer.from(entry, 'latin1')
      try {
        return decodePath(bytes, `PATH entry ${index + 1}`)
      } catch {
        return bytes
      }
    })
}

function inspectCandidate(candidate: string | Buffer, name: string, index: number) {
  let file = false
  try {
    file = statSync(candidate).isFile()
    if (!file) return
    accessSync(candidate, constants.X_OK)
    return 'executable'
  } catch (error) {
    if (typeof candidate === 'string') return file ? 'denied' : undefined
    const { code } = error as NodeJS.ErrnoException
    if (file && code === 'EACCES') return 'denied'
    if (!file && (code === 'ENOENT' || code === 'ENOTDIR')) return
    throw new Error(`cannot inspect non-UTF-8 PATH entry ${index + 1} for ${name}: ${code}`)
  }
}

function findTool(name: string, entries: (string | Buffer)[]) {
  let denied: string | Buffer | undefined
  for (const [index, entry] of entries.entries()) {
    const candidate =
      typeof entry === 'string'
        ? `${entry || '.'}/${name}`
        : Buffer.from(`${entry.toString('latin1')}/${name}`, 'latin1')
    const state = inspectCandidate(candidate, name, index)
    // Prefer a later executable, but never turn an existing denied candidate into a fallback.
    if (state === 'denied') denied ??= candidate
    if (state !== 'executable') continue
    if (typeof candidate !== 'string')
      throw new Error(`cannot launch ${name} from a non-UTF-8 PATH element (${index + 1})`)
    return candidate
  }
  if (Buffer.isBuffer(denied))
    throw new Error(`non-UTF-8 PATH contains a non-executable ${name}: EACCES`)
  return denied
}

function searchError(tool: string, code: number, pattern: string, output: Buffer | string) {
  process.stderr.write(`check-banned-strings: ${tool} failed (exit ${code}) for /${pattern}/: `)
  process.stderr.write(output)
  if (!(typeof output === 'string' ? output.endsWith('\n') : output.at(-1) === 10))
    process.stderr.write('\n')
}

function filterMeHits(hits: Buffer) {
  // Use a byte-preserving encoding: file names and matching lines need not be UTF-8.
  const lines = hits
    .toString('latin1')
    .split(/(?<=\n)/)
    .filter((line) => {
      const colon = line.indexOf(':')
      const path = colon === -1 ? line : line.slice(0, colon)
      if (path === 'apps/example-web/src/lib/auth.ts' || /\.(test|spec)\.(ts|tsx)$/.test(path))
        return false
      // Match the path/line-prefix handling of the original grep and rg output filter.
      const content = line.replace(/^[^:]+:[0-9]+:/, '').replace(/^[ \t]+/, '')
      return !(content.startsWith('//') || content.startsWith('*'))
    })
  return Buffer.from(lines.join(''), 'latin1')
}

async function main() {
  // Same override as the zero-edit scanner (including an empty value meaning default).
  const root = process.env.ZERO_EDIT_ROOT || resolve(import.meta.dir, '../..')
  try {
    process.chdir(root)
  } catch (error) {
    console.error('check-banned-strings: cannot enter root:', (error as Error).message)
    return 1
  }

  let apps: string[]
  try {
    apps = kitAppNames(zones)
  } catch (error) {
    console.error((error as Error).message)
    console.error(`check-banned-strings: cannot read the kit apps from ${zones}`)
    return 1
  }

  return scan(apps)
}

async function scan(apps: string[]) {
  let tool = 'rg'
  let executable: string | undefined
  try {
    const entries = pathEntries()
    executable = findTool(tool, entries)
    if (!executable) {
      tool = 'grep'
      executable = findTool(tool, entries)
    }
  } catch (error) {
    console.error('check-banned-strings:', (error as Error).message)
    return 1
  }
  // Preserve grep's case-sensitive fallback.
  const baseArgs = tool === 'rg' ? [...rgArgs, '-i'] : [...grepArgs, '-e']
  let failed = false

  async function search(pattern: string, paths: string[]) {
    if (!executable) throw new Error(`Executable not found in $PATH: ${tool}`)
    const child = Bun.spawn([executable, ...baseArgs, pattern, ...paths], {
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [stdout, stderr, exitCode] = await Promise.all([
      Bun.readableStreamToArrayBuffer(child.stdout),
      Bun.readableStreamToArrayBuffer(child.stderr),
      child.exited,
    ])
    if (exitCode === 1 && stderr.byteLength === 0) return
    return { exitCode, stdout: Buffer.from(stdout), stderr: Buffer.from(stderr) }
  }

  async function check(
    pattern: string,
    paths: string[],
    diagnostic: string,
    filter?: (hits: Buffer) => Buffer,
  ) {
    const result = await search(pattern, paths).catch((error: unknown) => {
      searchError(tool, 2, pattern, (error as Error).message)
      failed = true
    })
    if (!result) return
    const { exitCode, stdout, stderr } = result
    const hits = exitCode === 0 && filter ? filter(stdout) : stdout
    if (hits.length > 0) process.stdout.write(hits)
    if (exitCode !== 0 || stderr.length > 0) {
      searchError(tool, exitCode, pattern, stderr)
      failed = true
    }
    if (exitCode === 0 && hits.length > 0) {
      console.error(diagnostic)
      failed = true
    }
  }

  for (const target of ['packages', ...apps.map((app) => `apps/${app}`)]) {
    const info = stat(target)
    if (!(info?.isDirectory() || info?.isFile())) continue
    for (const pattern of banned) {
      await check(pattern, [target], `BANLIST HIT: pattern /${pattern}/ under ${target}`)
    }
  }

  // The R2 prefix check also applies to Product Apps and requires both roots to exist.
  await check(
    `joinObjectKey\\(['"]share`,
    ['packages', 'apps'],
    'BANLIST HIT: R2 share/ prefix in code',
  )

  const looseScope = 'apps/example-api/src/routes'
  if (stat(looseScope)?.isDirectory()) {
    await check(
      '\\.loose\\(',
      [looseScope],
      `BANLIST HIT: .loose() under ${looseScope} (ADR-0014 D6). Declare the exact fields the handler returns.`,
    )
  }

  const meScope = 'apps/example-web/src'
  if (stat(meScope)?.isDirectory()) {
    await check(
      '/api/me',
      [meScope],
      `BANLIST HIT: /api/me under ${meScope} outside lib/auth.ts (M-14). Use fetchMe.`,
      filterMeHits,
    )
  }

  if (failed) {
    console.error('check-banned-strings: FAILED')
    return 1
  }
  console.log('check-banned-strings: OK')
  return 0
}

if (import.meta.main) process.exitCode = await main()
