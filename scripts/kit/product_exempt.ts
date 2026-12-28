import { statSync } from 'node:fs'
import { capOf, fields, hasSpacedPath, isComment, isFile, type Unit } from './check_lib'

function isCanonical(path: string): boolean {
  // A trailing separator was ignored by shell field splitting; internal empty segments were not.
  return !path
    .replace(/\/$/, '')
    .split('/')
    .some((part) => !part || part === '.' || part === '..')
}

export function isProductApp(path: string): boolean {
  const workspace = /^apps\/([^/]+)\//.exec(path)?.[1]
  const name = workspace && /^(.+)-(?:api|web|mcp)$/.exec(workspace)?.[1]
  return Boolean(name && name !== 'example')
}

function isDirectory(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false
}

function invalidLine(
  line: string,
  path: string,
  unit: Unit,
  kit: Set<string>,
  seen: Set<string>,
  exists: (path: string, unit: Unit) => boolean,
): string | undefined {
  if (/[*?[]/.test(path)) return 'wildcard product exemption'
  if (!isCanonical(path)) return 'non-canonical'
  if (!isProductApp(path)) return 'not a product-app path'
  if (capOf(line, unit) === undefined) return 'missing cap'
  if (kit.has(path)) return 'duplicate vs kit'
  if (seen.has(path)) return 'duplicate'
  // Deleted paths must not stay green forever: fail closed when the exemption target is gone.
  if (!exists(path, unit)) return unit === 'lines' ? 'not a file' : 'not a directory'
}

export function validateProduct(
  text: string,
  kitText: string,
  display: string,
  unit: Unit,
  exists: (path: string, unit: Unit) => boolean = (path, kind) =>
    kind === 'lines' ? isFile(path) : isDirectory(path),
): boolean {
  if (hasSpacedPath(text)) {
    console.error(`ERROR: ${display}: exemption path contains spaces`)
    return false
  }
  const kit = new Set(
    kitText
      .split('\n')
      .filter((line) => !isComment(line))
      .map((line) => fields(line)[0]),
  )
  const seen = new Set<string>()
  let valid = true
  for (const line of text.split('\n')) {
    if (/^[ \t\v\f\r]*(?:#|$)/.test(line)) continue
    const path = fields(line)[0]
    const problem = invalidLine(line, path, unit, kit, seen, exists)
    if (problem) {
      console.error(`ERROR: ${display}: ${path} — ${problem}`)
      valid = false
    } else seen.add(path)
  }
  return valid
}
