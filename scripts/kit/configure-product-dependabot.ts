#!/usr/bin/env bun
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

try {
  const root = resolve(import.meta.dirname, '../..')
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
  const zones: {
    inheritance_file: string
    kit_origin_allowlist: string[]
    protected_files: string[]
    protected_prefixes: string[]
  } = JSON.parse(readFileSync(join(root, 'config/kit/zero-edit-zones.json'), 'utf8'))
  const marker: { upstreamCommit: string } = JSON.parse(
    readFileSync(join(root, zones.inheritance_file), 'utf8'),
  )
  const mergeHead = git('rev-parse', '--git-path', 'MERGE_HEAD')
  if (existsSync(resolve(root, mergeHead)))
    throw new Error('finish and commit the merge before generating')
  const committedMarker = git('show', `HEAD:${zones.inheritance_file}`)
  if (
    committedMarker !== readFileSync(join(root, zones.inheritance_file), 'utf8').trim() ||
    git('diff', '--cached', '--name-only', '--', zones.inheritance_file)
  )
    throw new Error('commit the inheritance marker before generating')
  let origin = ''
  try {
    origin = git('remote', 'get-url', 'origin')
      .replace(/\.git$/, '')
      .replace(/^git@github\.com:/, '')
      .replace(/^https:\/\/github\.com\//, '')
  } catch {}
  const identity = (process.env.GITHUB_REPOSITORY || origin).trim()
  if (!/^[^/\s]+\/[^/\s]+$/.test(identity) || zones.kit_origin_allowlist.includes(identity))
    throw new Error('real non-Kit Product repository identity required')
  const env = {
    ...process.env,
    ZERO_EDIT_MODE: '',
    ZERO_EDIT_HARNESS_SENTINEL: '',
    ZERO_EDIT_ROOT: root,
    ZERO_EDIT_ZONES_FILE: 'config/kit/zero-edit-zones.json',
  }
  execFileSync(
    'bun',
    [
      '--no-env-file',
      '--config=config/kit/bunfig.gates.toml',
      '--no-install',
      join(root, 'scripts/kit/check-zero-edit-zones.ts'),
      '--product-dependabot-preflight',
    ],
    { cwd: root, env, stdio: 'inherit' },
  )
  // Load the renderer only after preflight verifies its inherited bytes.
  const { productManifestDirectories, renderProductDependabot } = await import(
    './lib/product-dependabot.ts'
  )
  const base = marker.upstreamCommit.trim()
  const protectedManifest = (p: string) =>
    p === 'package.json' ||
    ((zones.protected_files.includes(p) || zones.protected_prefixes.some((x) => p.startsWith(x))) &&
      p.endsWith('/package.json'))
  const paths = new Set<string>()
  for (const args of [
    ['diff', '--no-renames', '--name-only', '-z', base, 'HEAD'],
    ['diff', '--no-renames', '--name-only', '-z', 'HEAD'],
    ['diff', '--no-renames', '--cached', '--name-only', '-z'],
    ['ls-files', '--others', '--exclude-standard', '-z'],
  ]) {
    for (const p of execFileSync('git', args, { cwd: root, encoding: 'utf8' }).split('\0'))
      if (p) paths.add(p)
  }
  if ([...paths].some(protectedManifest))
    throw new Error('protected Kit manifests must match the inherited baseline')
  const target = join(root, '.github/dependabot.yml')
  for (const p of [join(root, '.github'), target]) {
    const stat = lstatSync(p)
    if (stat.isSymbolicLink() || (p === target ? !stat.isFile() : !stat.isDirectory()))
      throw new Error('Dependabot path must be a regular file in a regular directory')
  }
  const entry = git('ls-files', '--stage', '--', '.github/dependabot.yml')
  if (!/^100644 [0-9a-f]+ 0\t\.github\/dependabot\.yml$/.test(entry))
    throw new Error('Dependabot file must be tracked as a regular file')
  writeFileSync(target, renderProductDependabot(productManifestDirectories(root, zones)))
  console.log('Generated .github/dependabot.yml; review the whole shared bun.lock on every update.')
} catch (error) {
  console.error(
    `configure-product-dependabot: ${error instanceof Error ? error.message : String(error)}`,
  )
  process.exitCode = 1
}
