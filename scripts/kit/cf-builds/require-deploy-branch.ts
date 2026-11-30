import { commandOutput, ROOT, readGit, refuse, requireNoDotenvRuntime } from './runtime'

// Only the CI-gated deploy/main may migrate, deploy or build the showcase (Roxabi/roxabi-boilerplate-cf#256).
export function requireDeployBranch(root: string, verb: 'build' | 'deploy'): void {
  requireNoDotenvRuntime()
  const raw =
    process.env.WORKERS_CI_BRANCH ||
    process.env.CF_PAGES_BRANCH ||
    commandOutput(readGit(root, 'rev-parse', '--abbrev-ref', 'HEAD').stdout)
  console.log(`cf-builds: branch '${raw || 'unknown'}'`)
  if (raw.replace(/^refs\/heads\//, '') !== 'deploy/main') {
    refuse(`error: refusing ${verb} — branch is '${raw || 'unknown'}', only deploy/main (CI-gated) is allowed.
  Break-glass: docs/kit/deploy-cloudflare.md § Break-glass.`)
  }
}

if (import.meta.main) requireDeployBranch(ROOT, process.argv[2] === 'build' ? 'build' : 'deploy')
