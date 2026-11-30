import { spawnSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'

const marker = 'config/product/inheritance.json'

function hasMarker(): boolean {
  try {
    return statSync(marker).isFile()
  } catch {
    return false
  }
}

// Kit checkouts have no marker. This check never auto-fetches.
if (hasMarker()) {
  try {
    const sha = String(JSON.parse(readFileSync(marker, 'utf8')).upstreamCommit ?? '').trim()
    const result = spawnSync('git', ['rev-parse', '--verify', `${sha}^{commit}`], {
      stdio: 'ignore',
    })
    if (result.status === 0) {
      console.log(`inheritance upstreamCommit=${sha}`)
    } else {
      console.error(
        `::error::inheritance upstreamCommit ${sha} not in history — deepen checkout or re-merge upstream`,
      )
      process.exitCode = 1
    }
  } catch (error) {
    console.error(String(error))
    process.exitCode = 1
  }
}
