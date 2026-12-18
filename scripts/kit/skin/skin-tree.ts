import { createHash } from 'node:crypto'
import {
  chmodSync,
  constants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
} from 'node:fs'
import { join } from 'node:path'

export type SkinTree = {
  files: Record<string, string>
  modes: Record<string, number>
}

const segment = /^[\w@-][\w@.-]*$/
export const sha256 = (bytes: string | Uint8Array) =>
  createHash('sha256').update(bytes).digest('hex')

export function relativePath(value: unknown, label: string): string {
  const parts = typeof value === 'string' ? value.replace(/^\.\//, '').split('/') : []
  if (!parts.every((part) => segment.test(part)) || parts.length === 0) {
    throw new Error(`Skin sync: ${label} must be a relative path inside the local copy`)
  }
  return parts.join('/')
}

/** Snapshot content and modes (including the root and empty directories), without following links. */
export function readSkinTree(root: string): SkinTree {
  const files: [string, string][] = []
  const modes: [string, number][] = []
  const walk = (path: string) => {
    const absolute = join(root, path)
    const entry = lstatSync(absolute)
    modes.push([path, entry.mode & 0o7777])
    if (path && entry.isFile()) {
      files.push([path, sha256(readFileSync(absolute))])
      return
    }
    if (!entry.isDirectory())
      throw new Error(`Skin sync: ${absolute} must be a local directory or regular file`)
    for (const name of readdirSync(absolute).sort()) {
      relativePath(name, 'file name')
      walk(path ? `${path}/${name}` : name)
    }
  }
  walk('')
  return { files: Object.fromEntries(files), modes: Object.fromEntries(modes) }
}

export const treeDigest = (tree: SkinTree) => sha256(JSON.stringify(tree))

/** Git records only the owner execute bit for a regular file. */
export const gitFileIdentity = (digest: string, mode: number) =>
  `${mode & 0o100 ? '100755' : '100644'}:${digest}`

export function gitFiles({ files, modes }: SkinTree): SkinTree['files'] {
  return Object.fromEntries(
    Object.entries(files).map(([path, digest]) => [path, gitFileIdentity(digest, modes[path]!)]),
  )
}

/** The fixture assertion surface compares bytes; adoption also compares modes. */
export const snapshot = (root: string) =>
  lstatSync(root, { throwIfNoEntry: false }) ? readSkinTree(root).files : null

/** The destination is inside private scratch, and no existing target file is replaced. */
export function copySkinTree(from: string, to: string, tree: SkinTree) {
  const directories = Object.entries(tree.modes)
    .filter(([path]) => !Object.hasOwn(tree.files, path))
    .sort(([a], [b]) => a.length - b.length)
  for (const [path] of directories) mkdirSync(join(to, path), { mode: 0o700 })
  for (const path of Object.keys(tree.files)) {
    copyFileSync(join(from, path), join(to, path), constants.COPYFILE_EXCL)
    chmodSync(join(to, path), tree.modes[path]!)
  }
  for (const [path, mode] of directories.reverse()) chmodSync(join(to, path), mode)
  if (treeDigest(readSkinTree(to)) !== treeDigest(tree)) {
    throw new Error('Skin sync: the source changed while it was copied; preview again')
  }
}

export function compareFiles(before: SkinTree['files'], after: SkinTree['files']) {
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
