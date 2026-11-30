#!/usr/bin/env bun
import { type SpawnSyncReturns, spawnSync } from 'node:child_process'
import {
  closeSync,
  ftruncateSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs'
import { constants, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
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

function main() {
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

  const scratch = mkdtempSync(join(tmpdir(), 'check-banned-strings-'))
  let fd: number | undefined
  try {
    const capture = join(scratch, 'search')
    fd = openSync(capture, 'a')
    return scan(apps, capture, fd)
  } finally {
    if (fd !== undefined) closeSync(fd)
    rmSync(scratch, { recursive: true, force: true })
  }
}

function searchExitCode(result: SpawnSyncReturns<Buffer>) {
  if (result.error) {
    return (result.error as NodeJS.ErrnoException).code === 'ENOENT' ? 127 : 126
  }
  return result.status ?? (result.signal ? 128 + constants.signals[result.signal] : 2)
}

function scan(apps: string[], capture: string, fd: number) {
  const rg = Bun.which('rg', { cwd: process.cwd() })
  const tool = rg ? 'rg' : 'grep'
  // Preserve grep's case-sensitive fallback.
  const baseArgs = rg ? [...rgArgs, '-i'] : [...grepArgs, '-e']
  let failed = false

  function check(
    pattern: string,
    paths: string[],
    diagnostic: string,
    filter?: (hits: Buffer) => Buffer,
  ) {
    const args = [...baseArgs, pattern, ...paths]
    ftruncateSync(fd, 0)
    // Merge both streams before capture.
    const result = spawnSync(tool, args, { stdio: ['ignore', fd, fd] })
    const exitCode = searchExitCode(result)
    if (result.error) {
      searchError(tool, exitCode, pattern, result.error.message)
      failed = true
      return
    }
    if (exitCode === 1) return

    const output = chomp(readFileSync(capture))
    if (exitCode !== 0) {
      searchError(tool, exitCode, pattern, output)
      failed = true
      return
    }

    const hits = output.length > 0 && filter ? chomp(filter(output)) : output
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
      check(pattern, [target], `BANLIST HIT: pattern /${pattern}/ under ${target}`)
    }
  }

  // The R2 prefix check also applies to Product Apps and requires both roots to exist.
  check(`joinObjectKey\\(['"]share`, ['packages', 'apps'], 'BANLIST HIT: R2 share/ prefix in code')

  const looseScope = 'apps/example-api/src/routes'
  if (stat(looseScope)?.isDirectory()) {
    check(
      '\\.loose\\(',
      [looseScope],
      `BANLIST HIT: .loose() under ${looseScope} (ADR-0014 D6). Declare the exact fields the handler returns.`,
    )
  }

  const meScope = 'apps/example-web/src'
  if (stat(meScope)?.isDirectory()) {
    check(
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

if (import.meta.main) process.exitCode = main()
