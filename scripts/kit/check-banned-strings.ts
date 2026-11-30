#!/usr/bin/env bun
import { statSync } from 'node:fs'
import { resolve } from 'node:path'
import { kitAppNames } from './lib/kit-apps'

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

function chomp(bytes: Buffer) {
  let end = bytes.length
  while (end > 0 && bytes[end - 1] === 10) end--
  return bytes.subarray(0, end)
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
    .split('\n')
    .filter((line) => {
      const colon = line.indexOf(':')
      const path = colon === -1 ? line : line.slice(0, colon)
      if (path === 'apps/example-web/src/lib/auth.ts' || /\.(test|spec)\.(ts|tsx)$/.test(path))
        return false
      // Match the path/line-prefix handling of the original grep and rg output filter.
      const content = line.replace(/^[^:]+:[0-9]+:/, '').replace(/^[ \t]+/, '')
      return !(content.startsWith('//') || content.startsWith('*'))
    })
  return Buffer.from(lines.join('\n'), 'latin1')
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
  // Bash searches the scan root for empty PATH entries and initializes PATH when unset.
  const defaultPath = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'
  const entries = (process.env.PATH ?? defaultPath).split(':').map((entry) => entry || '.')
  const cwd = process.cwd()
  const path = entries.join(':')
  function findTool(name: string) {
    const executable = Bun.which(name, { cwd, PATH: path })
    if (executable) return executable
    // Like Bash, prefer any executable but retain a non-executable candidate
    // if there is none, so a permissions error cannot turn into a fallback.
    for (const entry of entries) {
      const candidate = `${entry.startsWith('/') ? entry : `${cwd}/${entry}`}/${name}`
      if (stat(candidate)?.isFile()) return candidate
    }
  }
  const rg = findTool('rg')
  const executable = rg ?? findTool('grep')
  const tool = rg ? 'rg' : 'grep'
  // Preserve grep's case-sensitive fallback.
  const baseArgs = rg ? [...rgArgs, '-i'] : [...grepArgs, '-e']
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

    // Capture the two pipes independently to detect stderr on a no-match status.
    // Each stream's bytes stay in order; cross-stream writes are grouped stdout first.
    const output =
      stdout.byteLength && stderr.byteLength
        ? Buffer.concat([Buffer.from(stdout), Buffer.from(stderr)])
        : Buffer.from(stdout.byteLength ? stdout : stderr)
    return { exitCode, output }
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
    const { exitCode, output } = result

    if (exitCode !== 0) {
      searchError(tool, exitCode, pattern, exitCode === 1 ? output : chomp(output))
      failed = true
      return
    }

    const lines = chomp(output)
    const hits = lines.length > 0 && filter ? chomp(filter(lines)) : lines
    if (hits.length === 0) return
    process.stdout.write(hits)
    process.stdout.write('\n')
    console.error(diagnostic)
    failed = true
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
