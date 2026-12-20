import { commandOutput, ROOT, readGit, refuse, requireNoDotenvRuntime } from './runtime'

// Deploy verify compares the Worker version tag with deploy/<branch> (go-silex/unkillable-kit#215).
// An unverifiable tag refuses before any migration or deploy.
export function requireDeploySha(root: string): string {
  requireNoDotenvRuntime()
  const ciSha = process.env.WORKERS_CI_COMMIT_SHA
  const workersCi = process.env.WORKERS_CI
  const checkout = readGit(root, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}')
  if (checkout.status !== 0) {
    refuse(
      `error: refusing — ${root} is not a git checkout with a HEAD commit; the version tag cannot be verified.`,
    )
  }
  const head = commandOutput(checkout.stdout)
  if (workersCi && !ciSha) {
    refuse(
      'error: refusing — Workers Builds set no WORKERS_CI_COMMIT_SHA; the version tag cannot be verified.',
    )
  }
  if (ciSha) {
    if (!/^[0-9a-f]{40}$/.test(ciSha)) {
      refuse(
        `error: refusing — WORKERS_CI_COMMIT_SHA '${ciSha}' is not a full lowercase commit SHA.`,
      )
    }
    if (ciSha !== head) {
      refuse(`error: refusing — WORKERS_CI_COMMIT_SHA ${ciSha} is not the checkout HEAD ${head}.`)
    }
  }
  if (!workersCi) {
    const status = readGit(root, 'status', '--porcelain', '--untracked-files=all')
    if (status.status !== 0 || commandOutput(status.stdout)) {
      refuse(`error: refusing — the worktree has uncommitted changes (or git status failed): HEAD ${head} would not name the deployed code.
  Deploy from a clean checkout of deploy/<branch>. docs/kit/deploy-cloudflare.md § Version tag.`)
    }
  }
  console.error(`cf-builds: version tag ${head}`)
  return head
}

if (import.meta.main) console.log(requireDeploySha(ROOT))
