import { spawnSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const marker = 'config/product/inheritance.json'

function hasMarker(root: string): boolean {
  try {
    return statSync(join(root, marker)).isFile()
  } catch {
    return false
  }
}

// Kit checkouts have no marker. This check never auto-fetches.
export function inheritancePreflight(root: string, env: NodeJS.ProcessEnv): number {
  if (!hasMarker(root)) return 0
  try {
    const sha = String(
      JSON.parse(readFileSync(join(root, marker), 'utf8')).upstreamCommit ?? '',
    ).trim()
    const result = spawnSync('git', ['rev-parse', '--verify', `${sha}^{commit}`], {
      cwd: root,
      env,
      stdio: 'ignore',
    })
    if (result.status === 0) {
      console.log(`inheritance upstreamCommit=${sha}`)
      return 0
    }
    console.error(
      `::error::inheritance upstreamCommit ${sha} not in history — deepen checkout or re-merge upstream`,
    )
  } catch (error) {
    console.error(String(error))
  }
  return 1
}

if (import.meta.main) process.exitCode = inheritancePreflight(process.cwd(), process.env)
