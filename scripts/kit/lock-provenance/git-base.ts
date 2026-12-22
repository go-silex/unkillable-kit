import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

export type Git = (root: string, args: string[]) => string | undefined

const git: Git = (root, args) => {
  const result = spawnSync('git', ['-C', root, '--no-replace-objects', ...args], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
  if (result.status === 0) return result.stdout
}

function pushBefore(env: NodeJS.ProcessEnv): string | undefined {
  if (!env.GITHUB_EVENT_PATH) return
  try {
    const { before } = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'))
    if (typeof before === 'string' && /^[\da-f]{40}$/i.test(before) && !/^0+$/.test(before)) {
      return before.toLowerCase()
    }
  } catch {
    // A missing or malformed event cannot narrow the check.
  }
}

function baseRevision(
  run: (...args: string[]) => string | undefined,
  env: NodeJS.ProcessEnv,
): { rev: string } | { reason: string } {
  if (env.GITHUB_ACTIONS !== 'true') {
    if (!run('rev-parse', '--verify', 'origin/HEAD^{commit}')) {
      return { reason: 'missing origin/HEAD; run git remote set-head origin --auto' }
    }
    const rev = run('merge-base', 'HEAD', 'origin/HEAD')?.trim()
    return rev ? { rev } : { reason: 'no merge-base with origin/HEAD' }
  } else if (env.GITHUB_EVENT_NAME === 'pull_request') {
    const [head, first, second, ...others] =
      run('rev-list', '--parents', '-n', '1', 'HEAD')?.trim().split(/\s+/) ?? []
    if (!head || head !== env.GITHUB_SHA || !first || !second || others.length) {
      return { reason: 'pull request HEAD is not the two-parent merge at GITHUB_SHA' }
    }
    return { rev: first }
  } else if (env.GITHUB_EVENT_NAME === 'push') {
    const rev = pushBefore(env)
    if (rev && run('cat-file', '-t', rev)?.trim() === 'commit') return { rev }
    return { reason: 'push before is missing or not an existing commit' }
  }
  return { reason: 'no base for this GitHub event' }
}

/** Compare the Bun pin and lock against the same revision, never just the last commit. */
export function gitBase(root: string, env: NodeJS.ProcessEnv = process.env, runGit: Git = git) {
  const run = (...args: string[]) => runGit(root, args)
  const base = baseRevision(run, env)
  if ('reason' in base) return base
  const { rev } = base
  const blob = (path: string) => run('cat-file', 'blob', `${rev}:${path}`)
  function file(path: string) {
    const entry = run('ls-tree', rev, '--', path)
    if (entry === '') return
    // A blob's type alone does not exclude symlinks; inspect its mode as well.
    if (/^100(?:644|755) blob [\da-f]+\t/.test(entry ?? '') && entry?.endsWith(`\t${path}\n`)) {
      const text = blob(path)
      if (text !== undefined) return text
    }
    throw new Error(`${path} is not a readable regular file at the base`)
  }
  return { rev, file, blob }
}
