import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export function snapshotProductFixture(
  tree: string,
  git: (tree: string, ...args: string[]) => string,
) {
  const hash = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex')
  const head = git(tree, 'rev-parse', 'HEAD')
  const status = git(tree, 'status', '--porcelain=v1', '--untracked-files=all')
  const local = git(tree, 'config', '--local', '--list').split('\n').sort()
  const refs = git(tree, 'for-each-ref', '--format=%(refname) %(objectname)').split('\n').sort()
  // Include ignored/untracked files and the index: status alone misses modified bytes.
  const files: Record<string, string> = {}
  function scan(relative: string) {
    for (const entry of readdirSync(join(tree, relative), { withFileTypes: true })) {
      const path = join(relative, entry.name)
      if (entry.isFile()) files[path] = hash(join(tree, path))
      else if (entry.isDirectory() && path !== '.git') scan(path)
    }
  }
  scan('')
  const index = hash(join(git(tree, 'rev-parse', '--absolute-git-dir'), 'index'))
  return { head, status, local, refs, files, index }
}
