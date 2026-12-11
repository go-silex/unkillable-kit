import { committedPaths, pullRequestCheckout } from './root-gate-ci-context.ts'

const files = ['config/kit/zero-edit-zones.json', 'package.json', 'bun.lock']
const prefixes = ['scripts/kit', '.github/workflows']

function selected(role: string | undefined, root: string): boolean {
  if (role === 'product') return false
  if (role !== 'kit') throw new Error('invalid tree role for outer proof')
  switch (process.env.GITHUB_EVENT_NAME) {
    case 'workflow_dispatch':
      return true
    case 'push':
      return process.env.GITHUB_REF === 'refs/heads/main'
    case 'pull_request': {
      const pr = pullRequestCheckout(root)
      if (!pr) throw new Error('missing pull-request context for outer proof')
      return (
        pr.baseAdvanced ||
        committedPaths(root, pr.base, pr.checkout).some(
          (path) =>
            files.includes(path) ||
            prefixes.some((dir) => path === dir || path.startsWith(`${dir}/`)),
        )
      )
    }
    default:
      throw new Error('unsupported event for outer proof')
  }
}

console.log(selected(process.argv[2], process.cwd()))
