#!/usr/bin/env bun
import { lstatSync, statSync } from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import { checkoutEntries, checkoutLsFilesArgs } from './lib/checkout-ls-files.ts'
import { type KitApps, loadKitApps } from './lib/kit-apps.ts'
import {
  assertChildPath,
  assertEntryPath,
  checkedEnvPath,
  decodePath,
  defaultLogicalRoot,
  physicalPath,
  resolveLogicalPath,
  resolveTool,
} from './lib/physical-path'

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
const rgFileArgs = ['-nHi', '--no-config', '--no-ignore']
const rgWalkArgs = [
  '-n',
  '--hidden',
  '--no-config',
  '--no-ignore-parent',
  '--no-ignore-dot',
  '--no-ignore-exclude',
  '--no-ignore-global',
  ...excludedDirs.flatMap((dir) => ['--glob', `!**/${dir}/**`]),
  '-i',
]
const grepArgs = ['-RInE', ...excludedDirs.map((dir) => `--exclude-dir=${dir}`)]
// Git runs without system or global config, and without an ambient repository (`GIT_DIR`, …).
const gitEnv = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0' }

function stat(path: string) {
  try {
    return statSync(path)
  } catch {}
}

function searchError(tool: string, code: number, pattern: string, output: Buffer | string) {
  process.stderr.write(`check-banned-strings: ${tool} failed (exit ${code}) for /${pattern}/: `)
  process.stderr.write(output)
  if (!(typeof output === 'string' ? output.endsWith('\n') : output.at(-1) === 10))
    process.stderr.write('\n')
}

function filterMeHits(hits: Buffer) {
  const kept: Buffer[] = []
  const colon = Buffer.from(':')
  let start = 0
  while (start < hits.length) {
    // The delimiter belongs to the search engine, not the path, which may contain ':' or LF.
    const split = hits.indexOf(0, start)
    if (split <= start) return hits
    const newline = hits.indexOf(10, split + 1)
    const end = newline === -1 ? hits.length : newline + 1
    const text = hits.toString('latin1', split + 1, end)
    if (!/^[0-9]+:/.test(text)) return hits
    const path = hits.toString('latin1', start, split)
    if (!allowedMeHit(path, text)) {
      kept.push(hits.subarray(start, split), colon, hits.subarray(split + 1, end))
    }
    start = end
  }
  return Buffer.concat(kept)
}

function allowedMeHit(path: string, text: string): boolean {
  if (path === 'apps/example-web/src/lib/auth.ts' || /\.(test|spec)\.(ts|tsx)$/.test(path))
    return true
  const content = text.replace(/^[0-9]+:[ \t]*/, '')
  return content.startsWith('//') || content.startsWith('*')
}

async function main() {
  let cwd: string
  try {
    assertEntryPath()
    // Refuse a lossy starting directory or symlink destination before scanning.
    const start = physicalPath('.')
    const override = checkedEnvPath('ZERO_EDIT_ROOT', process.env.ZERO_EDIT_ROOT)
    process.chdir(
      override ? resolveLogicalPath(override, start) : defaultLogicalRoot(import.meta.dir),
    )
    cwd = physicalPath('.')
  } catch (error) {
    console.error('check-banned-strings: cannot enter root:', (error as Error).message)
    return 1
  }

  let apps: KitApps
  try {
    apps = loadKitApps(cwd)
  } catch (error) {
    console.error((error as Error).message)
    console.error(`check-banned-strings: cannot read the kit apps from ${zones}`)
    return 1
  }

  for (const app of apps.omitted)
    console.log(`check-banned-strings: skipped App scopes for omitted Kit App ${app}`)
  return scan(apps.carried, cwd)
}

function gitMarkerDirectory(cwd: string): string | undefined {
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (lstatSync(`${dir}/.git`, { throwIfNoEntry: false })) return dir
    if (dirname(dir) === dir) return
  }
}

function gitOutput(git: string, cwd: string, args: string[]): Buffer {
  const { stdout, stderr, exitCode } = Bun.spawnSync(
    [git, '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', ...args],
    { cwd, env: gitEnv },
  )
  if (exitCode !== 0 || stderr.length > 0) {
    const detail = stderr.toString().trim()
    throw new Error(
      `cannot enumerate the Git inventory (exit ${exitCode})${detail && `: ${detail}`}`,
    )
  }
  return stdout
}

function gitPath(git: string, cwd: string, option: '--show-toplevel' | '--show-prefix'): string {
  const output = gitOutput(git, cwd, ['rev-parse', option])
  if (output.at(-1) !== 10) throw new Error(`unterminated Git path from ${option}`)
  // Each query has one record. Remove only Git's terminator, not LF bytes in the path.
  return decodePath(output.subarray(0, -1), `Git ${option}`)
}

function assertGitWorktree(git: string, cwd: string): string {
  const top = gitPath(git, cwd, '--show-toplevel')
  if (!isAbsolute(top)) throw new Error(`Git worktree ${top} cannot own scan root ${cwd}`)
  const physicalTop = physicalPath(top)
  const prefix = gitPath(git, cwd, '--show-prefix')
  const base = physicalTop.endsWith('/') ? physicalTop : `${physicalTop}/`
  const expected =
    cwd === physicalTop ? '' : cwd.startsWith(base) ? `${cwd.slice(base.length)}/` : undefined
  if (prefix !== expected) {
    throw new Error(`Git worktree ${top} does not own scan root ${cwd} (Git prefix: ${prefix})`)
  }
  return physicalTop
}

function assertNoEnclosingIndex(git: string, cwd: string, worktree: string) {
  let dir = worktree
  while (dirname(dir) !== dir) {
    const enclosing = gitMarkerDirectory(dirname(dir))
    if (!enclosing) return
    dir = enclosing
    const top = physicalPath(gitPath(git, enclosing, '--show-toplevel'))
    const base = top.endsWith('/') ? top : `${top}/`
    // Discovery can skip invalid inner markers; never move inward for a redirected worktree.
    if (enclosing.startsWith(base)) dir = top
    if (top === worktree || !worktree.startsWith(base)) continue
    const subtree = `${cwd.slice(base.length)}/`
    // Git also returns the gitlink at an exact submodule root, even with a trailing slash.
    const tracked = gitOutput(git, enclosing, [
      'ls-files',
      '-z',
      '--cached',
      '--full-name',
      '--',
      `:(top,literal)${subtree}`,
    ])
    if (hasTrackedDescendant(tracked, subtree)) {
      throw new Error(`scan root is also tracked by an enclosing repository at ${top}`)
    }
  }
}

function hasTrackedDescendant(entries: Buffer, subtree: string): boolean {
  const prefix = Buffer.from(subtree)
  for (let start = 0; start < entries.length; ) {
    const end = entries.indexOf(0, start)
    if (end === -1) throw new Error('unterminated path in enclosing Git inventory')
    if (
      end - start > prefix.length &&
      entries.subarray(start, start + prefix.length).equals(prefix)
    ) {
      return true
    }
    start = end + 1
  }
  return false
}

function gitFiles(cwd: string): string[] | undefined {
  // A marker selects Git mode, but only Git may resolve ownership and worktree layout.
  if (!gitMarkerDirectory(cwd)) return
  const git = resolveTool('git', cwd)
  if (!git) throw new Error('Git is required to enumerate the checkout')
  assertChildPath()
  const worktree = assertGitWorktree(git, cwd)
  assertNoEnclosingIndex(git, cwd, worktree)
  // The HEAD probe runs this Git in this environment, as the listing does.
  const stdout = gitOutput(
    git,
    cwd,
    checkoutLsFilesArgs(
      cwd,
      {
        untracked: { excludePerDirectory: '.gitignore' },
        pathspecs: [
          'packages',
          'apps',
          ...excludedDirs.map((dir) => `:(exclude,glob)**/${dir}/**`),
        ],
        git,
      },
      gitEnv,
    ),
  )
  const dirs = new Map<string, boolean>()
  const listed: string[] = []
  let start = 0
  while (start < stdout.length) {
    const end = stdout.indexOf(0, start)
    if (end === -1) throw new Error('unterminated path in Git inventory')
    listed.push(decodePath(stdout.subarray(start, end), 'Git inventory'))
    start = end + 1
  }
  const paths: string[] = []
  for (const entry of checkoutEntries(cwd, listed, { git }, gitEnv)) {
    if (entry.kind === 'live' && inventoryFile(entry.path, dirs)) paths.push(entry.path)
  }
  return paths
}

function inventoryFile(path: string, dirs: Map<string, boolean>): boolean {
  if (!/^(?:apps|packages)(?:\/|$)/.test(path) || /(?:^|\/)\.{1,2}(?:\/|$)/.test(path)) {
    throw new Error(`unexpected path in Git inventory: ${path}`)
  }
  if (!inventoryDir(dirname(path), dirs)) return false
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (!info) return false // A deleted working file has no contents to search.
  if (!info.isFile()) throw new Error(`not a regular file in Git inventory: ${path}`)
  return true
}

function inventoryDir(path: string, dirs: Map<string, boolean>): boolean {
  if (path === '.') return true
  const existing = dirs.get(path)
  if (existing !== undefined) return existing
  if (!inventoryDir(dirname(path), dirs)) return false
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (info && !info.isDirectory()) throw new Error(`not a directory in Git inventory: ${path}`)
  dirs.set(path, info !== undefined)
  return info !== undefined
}

function scopedBatches(files: string[] | undefined, roots: string[]): string[][] {
  if (files === undefined) return [roots]
  // Preserve the R2 diagnostic on missing roots; a known empty scope needs no invocation.
  const scoped = roots.filter((root) => !stat(root))
  for (const file of files) {
    if (roots.some((root) => file === root || file.startsWith(`${root}/`))) scoped.push(file)
  }
  const batches: string[][] = []
  let count = 0
  let batch: string[] = []
  for (const file of scoped) {
    const bytes = Buffer.byteLength(file) + 1
    if (count + bytes > 32 * 1024 && batch.length > 0) {
      batches.push(batch)
      batch = []
      count = 0
    }
    count += bytes
    batch.push(file)
  }
  if (batch.length > 0) batches.push(batch)
  return batches
}

function searchTool(cwd: string, explicit: boolean) {
  const rg = resolveTool('rg', cwd)
  if (rg) return { tool: 'rg', executable: rg, baseArgs: explicit ? rgFileArgs : rgWalkArgs }
  // Preserve grep's case-sensitive fallback.
  return {
    tool: 'grep',
    executable: resolveTool('grep', cwd),
    baseArgs: explicit ? ['-InHE', '-e'] : [...grepArgs, '-e'],
  }
}

async function scan(carried: string[], cwd: string) {
  let files: string[] | undefined
  let runner: { tool: string; executable: string | undefined; baseArgs: string[] }
  try {
    files = gitFiles(cwd)
    runner = searchTool(cwd, files !== undefined)
    if (runner.executable) assertChildPath()
  } catch (error) {
    console.error('check-banned-strings:', (error as Error).message)
    return 1
  }
  const { tool, executable, baseArgs } = runner
  let failed = false

  async function search(pattern: string, paths: string[], framed: boolean) {
    if (!executable) throw new Error(`Executable not found in $PATH: ${tool}`)
    const operands = files === undefined ? paths : ['--', ...paths]
    const framing = framed ? [tool === 'rg' ? '--null' : '-Z'] : []
    const child = Bun.spawn([executable, ...framing, ...baseArgs, pattern, ...operands], {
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
    batches: string[][],
    diagnostic: string,
    filter?: (hits: Buffer) => Buffer,
  ) {
    for (const batch of batches) await checkBatch(pattern, batch, diagnostic, filter)
  }

  async function checkBatch(
    pattern: string,
    paths: string[],
    diagnostic: string,
    filter?: (hits: Buffer) => Buffer,
  ) {
    const result = await search(pattern, paths, filter !== undefined).catch((error: unknown) => {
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

  const targets = carried.map((app) => `apps/${app}`)
  const packages = stat('packages')
  if (packages?.isDirectory() || packages?.isFile()) targets.unshift('packages')
  for (const target of targets) {
    const batches = scopedBatches(files, [target])
    for (const pattern of banned) {
      await check(pattern, batches, `BANLIST HIT: pattern /${pattern}/ under ${target}`)
    }
  }

  // The R2 prefix check also applies to Product Apps and requires both roots to exist.
  await check(
    `joinObjectKey\\(['"]share`,
    scopedBatches(files, ['packages', 'apps']),
    'BANLIST HIT: R2 share/ prefix in code',
  )

  const looseScope = 'apps/example-api/src/routes'
  if (carried.includes('example-api')) {
    await check(
      '\\.loose\\(',
      scopedBatches(files, [looseScope]),
      `BANLIST HIT: .loose() under ${looseScope} (ADR-0014 D6). Declare the exact fields the handler returns.`,
    )
  }

  const meScope = 'apps/example-web/src'
  if (carried.includes('example-web')) {
    await check(
      '/api/me',
      scopedBatches(files, [meScope]),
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
