import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT, refuse, run } from './runtime'

export function requireBunVersion(root: string, cwd: string): void {
  const manifest = join(root, 'package.json')
  let text = ''
  try {
    text = readFileSync(manifest, 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    // Retain the legacy pin reader's I/O diagnostics on the compatibility path.
    if (code === 'EISDIR') console.error(`sed: read error on ${manifest}: Is a directory`)
    else if (code === 'ENOENT')
      console.error(`sed: can't read ${manifest}: No such file or directory`)
    else if (code === 'EACCES') console.error(`sed: can't read ${manifest}: Permission denied`)
    else throw error
  }
  // Keep the legacy line-based pin grammar, including refusal of multiple nonempty pin lines.
  const spec = Array.from(
    text.matchAll(/(?:^|\n)[ \t\r\f\v]*"packageManager"[ \t\r\f\v]*:[ \t\r\f\v]*"bun@([^"\n]*)"/g),
    (match) => match[1],
  )
    .join('\n')
    .replace(/\n+$/, '')
  if (!/^[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?$/.test(spec)) {
    refuse(
      `error: package.json#packageManager names no bun@<version> (bun@<x.y.z>, optional -pre or +metadata; got '${spec}') — refusing to guess the Bun version.`,
    )
  }
  const want = spec.split('+', 1)[0]
  const have = run('bun', ['--version'], cwd, true)
  console.log(`cf-builds: bun ${have} (package.json#packageManager bun@${want})`)
  if (have !== want) {
    refuse(`error: refusing — bun ${have} is not package.json#packageManager bun@${want}.
  Workers Builds: check package.json#packageManager at the configured root and repository root.
  Pages: set the build variable BUN_VERSION=${want} on this project.
  See docs/kit/deploy-cloudflare.md § Bun and Node versions.`)
  }
}

if (import.meta.main) requireBunVersion(ROOT, process.cwd())
