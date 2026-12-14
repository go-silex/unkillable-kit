import { spawnSync } from 'node:child_process'
import { KitAppsError, omissionInheritance, readDeclaration } from './lib/kit-apps.ts'

// Coverage parts and merges check out only the tested commit (go-silex/unkillable-kit#223). A
// Product that omits Kit Apps validates the omission at its inherited Kit commit (ADR-0027 D2),
// so this fetches that commit before the runner. An invalid declaration or marker fails here
// with the loader's refusal; without a declaration nothing is fetched.
function fetchInheritedCommit(root: string, env: NodeJS.ProcessEnv): number {
  try {
    if (readDeclaration(root) === undefined) return 0
    const { commit } = omissionInheritance(root, env)
    const args = ['fetch', '--no-tags', '--depth=1', 'origin', commit]
    return spawnSync('git', args, { cwd: root, env, stdio: 'inherit' }).status ?? 1
  } catch (error) {
    if (!(error instanceof KitAppsError)) throw error
    console.error(`::error::${error.message}`)
    return 1
  }
}

process.exitCode = fetchInheritedCommit(process.cwd(), process.env)
