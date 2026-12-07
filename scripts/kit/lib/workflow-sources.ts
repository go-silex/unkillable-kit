import { existsSync, readdirSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

/** Enumerate the requested YAML trees in root-relative order. */
export function workflowSources(root: string, include: readonly string[]): string[] {
  const files: string[] = []
  function walk(dir: string): void {
    if (!existsSync(dir)) return
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name)
      const stat = statSync(path)
      if (stat.isDirectory()) walk(path)
      else if (stat.isFile() && /\.ya?ml$/i.test(name)) files.push(path)
    }
  }
  for (const dir of include) walk(join(root, dir))
  const rel = (path: string) => relative(root, path).split(sep).join('/') || '.'
  return files.sort((a, b) => {
    const left = rel(a)
    const right = rel(b)
    return left < right ? -1 : left > right ? 1 : 0
  })
}

/** Split a YAML line into code and comment, ignoring `#` inside quotes. */
export function splitComment(line: string): [string, string] {
  let quote = ''
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]
    if (quote) {
      if (char === quote && line[index - 1] !== '\\') quote = ''
    } else if (char === '"' || char === "'") quote = char
    else if (char === '#') return [line.slice(0, index), line.slice(index + 1)]
  }
  return [line, '']
}
