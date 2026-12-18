import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** Relative path → SHA-256 of every regular file below a directory. */
export type SkinFiles = Record<string, string>

const segment = /^[\w@-][\w@.-]*$/

export const sha256 = (bytes: string | Uint8Array) =>
  createHash('sha256').update(bytes).digest('hex')

/** A file's digest, or null when the path does not exist. Links and directories are refused. */
export function fileDigest(path: string): string | null {
  const entry = lstatSync(path, { throwIfNoEntry: false })
  if (!entry) return null
  if (!entry.isFile()) throw new Error(`Skin sync: ${path} must be a regular file`)
  return sha256(readFileSync(path))
}

/** Same segment rule as the reader: no hidden, parent, absolute or empty segments. */
export function relativePath(value: unknown, label: string): string {
  const parts = typeof value === 'string' ? value.replace(/^\.\//, '').split('/') : []
  if (parts.length === 0 || !parts.every((part) => segment.test(part))) {
    throw new Error(`Skin sync: ${label} must be a relative path inside the local copy`)
  }
  return parts.join('/')
}

/** Refuse a path whose existing segments below `root` are links or files, before any write. */
export function plainDirectories(root: string, relative: string) {
  let path = root
  for (const part of relative.split('/')) {
    path = join(path, part)
    const entry = lstatSync(path, { throwIfNoEntry: false })
    if (!entry) return
    if (!entry.isDirectory()) throw new Error(`Skin sync: ${path} must be a local directory`)
  }
}

/** Snapshot a local copy, refusing links, special files and names the reader would refuse. */
export function snapshot(root: string): SkinFiles | null {
  const top = lstatSync(root, { throwIfNoEntry: false })
  if (!top) return null
  if (!top.isDirectory()) throw new Error(`Skin sync: ${root} must be a local directory`)
  const files: SkinFiles = {}
  const walk = (relative: string) => {
    for (const name of readdirSync(join(root, relative)).sort()) {
      const path = relative ? `${relative}/${name}` : name
      const entry = lstatSync(join(root, path))
      if (!(segment.test(name) && (entry.isDirectory() || entry.isFile()))) {
        throw new Error(`Skin sync: ${path} must be a regular file or directory with a plain name`)
      }
      if (entry.isDirectory()) walk(path)
      else files[path] = sha256(readFileSync(join(root, path)))
    }
  }
  walk('')
  return files
}

/** Copy the listed files with their modes, then give each copied directory its source mode. */
export function copyFiles(from: string, to: string, files: SkinFiles) {
  mkdirSync(to, { recursive: true })
  const directories = new Set([''])
  for (const path of Object.keys(files)) {
    for (let parent = dirname(path); parent !== '.'; parent = dirname(parent)) {
      directories.add(parent)
    }
    mkdirSync(dirname(join(to, path)), { recursive: true })
    copyFileSync(join(from, path), join(to, path))
  }
  // Deepest first, so a read-only directory is restricted only after its content is copied.
  for (const path of [...directories].sort((a, b) => b.length - a.length)) {
    chmodSync(join(to, path), lstatSync(join(from, path)).mode & 0o7777)
  }
}

export function compareFiles(before: SkinFiles, after: SkinFiles) {
  const paths = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()
  return {
    added: paths.filter((path) => !Object.hasOwn(before, path)),
    changed: paths.filter(
      (path) =>
        Object.hasOwn(before, path) && Object.hasOwn(after, path) && before[path] !== after[path],
    ),
    removed: paths.filter((path) => !Object.hasOwn(after, path)),
  }
}
