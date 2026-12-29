#!/usr/bin/env bun
import { execFileSync } from 'node:child_process'
/**
 * ADR-0009 D5 tree classifier — shared by extract-dry-run and (future) zero-edit.
 *
 * Env overrides (harness-only):
 *   EXTRACT_MODE + EXTRACT_HARNESS_SENTINEL
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export type Mode = 'kit' | 'product'
type Options = {
  root: string
  zonesFile?: string
  modeEnv?: string
  harnessSentinel?: string
  /** Read for `GITHUB_REPOSITORY`; the Root passes its tasks' environment. */
  env?: NodeJS.ProcessEnv
}

/** Null only when `path` is missing; any other read failure is not an absence and throws. */
function loadJson<T>(path: string, label: string): T | null {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new Error(`cannot read ${label}: ${path}: ${e instanceof Error ? e.message : String(e)}`)
  }
  try {
    return JSON.parse(text)
  } catch (e) {
    throw new Error(
      `invalid JSON (${label}): ${path}: ${e instanceof Error ? e.message : String(e)}`,
    )
  }
}

function git(root: string, args: string[], { allowFail = false, env = process.env } = {}) {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', env, stdio: 'pipe' }).trim()
  } catch (e) {
    if (allowFail) return ''
    const error = e as { stderr?: Buffer | string; message?: string }
    const err = (error.stderr || error.message || '').toString()
    throw new Error(`git ${args.join(' ')} failed:\n${err}`)
  }
}

// GitHub owner/repo. ssh://git@github.com/o/r.git is the same slug as git@github.com:o/r.git.
// Cleartext http and any other host stay unclassifiable.
const githubOrigin =
  /^(?:https:\/\/github\.com\/|ssh:\/\/(?:git@)?github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?$/

function normalizeOriginUrl(url: string): string {
  const raw = (url || '').trim()
  if (!raw) return ''
  // Credentials in a remote URL never reach an identity or a diagnostic.
  const stripped = raw.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/]*@/i, '$1')
  return (
    githubOrigin.exec(raw)?.[1] ??
    githubOrigin.exec(stripped)?.[1] ??
    stripped.replace(/\.git$/, '')
  )
}

function classifyFromMarkers({
  hasInheritance,
  onAllowlist,
  identity,
  inheritanceFile,
}: {
  hasInheritance: boolean
  onAllowlist: boolean
  identity: string
  inheritanceFile: string
}): Mode {
  if (hasInheritance) {
    if (onAllowlist) {
      throw new Error(
        `inheritance marker present on kit-allowlisted origin "${identity}" — mirrors/kits must not carry product markers`,
      )
    }
    return 'product'
  }
  if (onAllowlist) return 'kit'
  throw new Error(
    `cannot classify repo (no marker, origin/identity "${identity || '(empty)'}" not in kit_origin_allowlist).\n` +
      `  Product: add ${inheritanceFile} after merge upstream.\n` +
      `  Kit/mirror: add repo to config/kit/zero-edit-zones.json kit_origin_allowlist.`,
  )
}

function modeFromHarness(modeEnv: string, classifiedMode: Mode, harnessSentinel: string): Mode {
  const harnessOk = modeEnv && harnessSentinel && existsSync(harnessSentinel)
  if (!harnessOk) {
    throw new Error(
      `EXTRACT_MODE is set but EXTRACT_HARNESS_SENTINEL is missing/unusable — forbidden on normal lefthook/CI (ADR-0009 D5)`,
    )
  }
  if (!['kit', 'product', 'strict', 'mono'].includes(modeEnv)) {
    throw new Error(`unknown EXTRACT_MODE "${modeEnv}" (use kit|product|strict|mono)`)
  }
  if (modeEnv === 'kit' || modeEnv === 'strict') return 'kit'
  // product / mono: permissive audit labels — never bypass kit allowlist on kit trees.
  return classifiedMode === 'kit' ? 'kit' : 'product'
}

const defaultZonesFile = 'config/kit/zero-edit-zones.json'

/** The zones config and whether the tree carries its Product inheritance marker. */
function readMarker(root: string, zonesFile: string) {
  const zonesPath = join(root, zonesFile)
  const zones = loadJson<{
    version?: number
    inheritance_file?: string
    kit_origin_allowlist?: string[]
  }>(zonesPath, 'zones')
  if (zones?.version !== 1) {
    throw new Error(`zones config must have version: 1 (${zonesPath})`)
  }
  const inheritanceFile = zones.inheritance_file || 'config/product/inheritance.json'
  const inheritanceDoc = loadJson<{ upstreamCommit?: unknown }>(
    join(root, inheritanceFile),
    'inheritance',
  )
  return { zones, inheritanceFile, hasInheritance: Boolean(inheritanceDoc?.upstreamCommit) }
}

/** True when the tree carries the Product inheritance marker; no origin is read. */
export function hasProductMarker(root: string, zonesFile = defaultZonesFile): boolean {
  return readMarker(root, zonesFile).hasInheritance
}

export function resolveTreeIdentity({
  root,
  zonesFile = defaultZonesFile,
  modeEnv = '',
  harnessSentinel = '',
  env,
}: Options): { mode: Mode; identity: string; classifiedMode: Mode } {
  const { zones, inheritanceFile, hasInheritance } = readMarker(root, zonesFile)
  const allowlist = new Set(zones.kit_origin_allowlist || [])

  const originUrl = git(root, ['remote', 'get-url', 'origin'], { allowFail: true, env })
  const originId = normalizeOriginUrl(originUrl)
  // Read in place so the Root's scanner environment review still sees it.
  const ghRepo = ((env ? env.GITHUB_REPOSITORY : process.env.GITHUB_REPOSITORY) || '').trim()
  const identity = ghRepo || originId
  const onAllowlist = identity !== '' && allowlist.has(identity)

  const classifiedMode = classifyFromMarkers({
    hasInheritance,
    onAllowlist,
    identity,
    inheritanceFile,
  })

  if (!modeEnv) return { mode: classifiedMode, identity, classifiedMode }
  return {
    mode: modeFromHarness(modeEnv, classifiedMode, harnessSentinel),
    identity,
    classifiedMode,
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]

if (isMain) {
  const root = process.env.ROOT || process.cwd()
  const modeEnv = process.env.EXTRACT_MODE || ''
  const harnessSentinel = process.env.EXTRACT_HARNESS_SENTINEL || ''
  try {
    const { mode, identity } = resolveTreeIdentity({ root, modeEnv, harnessSentinel })
    console.log(`mode=${mode} identity=${identity || '(none)'}`)
  } catch (e) {
    console.error(`resolve-tree-identity: ${e instanceof Error ? e.message : String(e)}`)
    process.exit(1)
  }
}
