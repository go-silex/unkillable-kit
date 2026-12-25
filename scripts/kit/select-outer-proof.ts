import { committedPaths, pullRequestCheckout } from './root-gate-ci-context.ts'
import { documentaryPath } from './root-gate-tooling-inputs.ts'

const files = ['config/kit/zero-edit-zones.json', 'package.json', 'bun.lock']
const prefixes = ['scripts/kit', '.github/workflows']

/** `true`: every shard in its own job. `core`: the Core shard alone, inside Root core. */
type Selection = 'true' | 'core' | 'false'

function selected(role: string | undefined, root: string): Selection {
  if (role === 'product') return 'false'
  if (role !== 'kit') throw new Error('invalid tree role for outer proof')
  switch (process.env.GITHUB_EVENT_NAME) {
    case 'workflow_dispatch':
      return 'true'
    case 'push':
      return process.env.GITHUB_REF === 'refs/heads/main' ? 'true' : 'false'
    case 'pull_request': {
      const pr = pullRequestCheckout(root)
      if (!pr) throw new Error('missing pull-request context for outer proof')
      const paths = committedPaths(root, pr.base, pr.checkout)
      const full = (path: string) =>
        files.includes(path) || prefixes.some((dir) => path === dir || path.startsWith(`${dir}/`))
      if (pr.baseAdvanced || paths.some(full)) return 'true'
      // A Product can inherit a file whose only users are Apps it omits: Core rejects it there.
      return paths.every(documentaryPath) ? 'false' : 'core'
    }
    default:
      throw new Error('unsupported event for outer proof')
  }
}

console.log(selected(process.argv[2], process.cwd()))
