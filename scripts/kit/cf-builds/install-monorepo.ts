import { statSync } from 'node:fs'
import { join } from 'node:path'
import { requireBunVersion } from './require-bun-version'
import { ROOT, run } from './runtime'

function installMonorepo(root: string): void {
  // Reproduce the reviewed lock even on a Bun that re-checks locked versions (e.g. 1.4.0).
  // docs/kit/security-dependabot.md § Install-time layers.
  run('bun', ['install', '--frozen-lockfile', '--minimum-release-age', '0'], root)
}

export function ensureShowcaseInstall(root: string): void {
  requireBunVersion(root, root)
  if (!statSync(join(root, 'node_modules'), { throwIfNoEntry: false })?.isDirectory()) {
    installMonorepo(root)
  }
}

if (import.meta.main) {
  requireBunVersion(ROOT, ROOT)
  installMonorepo(ROOT)
}
