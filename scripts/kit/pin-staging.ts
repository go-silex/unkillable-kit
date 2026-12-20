import { appendFileSync } from 'node:fs'

const configPath = 'config/product/staging-pin.json'
const manualSync =
  'Manual sync: create or reconcile staging by hand without rewriting its history; see docs/kit/deploy-cloudflare.md.'
const bot = 'github-actions[bot]'
const email = '41898282+github-actions[bot]@users.noreply.github.com'

type GitResult = { status: number; text: string; error: string }

function git(args: string[], env = process.env): GitResult {
  const result = Bun.spawnSync(['git', ...args], { stdin: 'ignore', env })
  return {
    status: result.exitCode,
    text: result.stdout.toString(),
    error: result.stderr.toString(),
  }
}

function requireGit(result: GitResult, operation: string): string {
  if (result.status !== 0) throw new Error(`${operation} failed: ${result.error.trim()}`)
  return result.text
}

function isAncestor(older: string, newer: string): boolean {
  const result = git(['merge-base', '--is-ancestor', older, newer])
  if (result.status === 1) return false
  requireGit(result, 'git merge-base')
  return true
}

function validConfig(source: string): boolean {
  try {
    const config: unknown = JSON.parse(source)
    return (
      !!config &&
      typeof config === 'object' &&
      Object.hasOwn(config, 'enabled') &&
      'enabled' in config &&
      config.enabled === true &&
      Object.keys(config).length === 1
    )
  } catch {
    return false
  }
}

function optedIn(deploy: string): boolean {
  // Read the promoted commit, not a filesystem path that may be dirty or a symlink.
  const entry = requireGit(git(['ls-tree', deploy, '--', configPath]), 'git ls-tree')
  if (!entry) return false
  const blob = /^100(?:644|755) blob ([a-f0-9]+)\t/.exec(entry)?.[1]
  if (blob && validConfig(requireGit(git(['cat-file', 'blob', blob]), 'git cat-file'))) {
    return true
  }
  throw new Error(`${configPath} must be a regular JSON file containing {"enabled": true}.`)
}

function describeConflicts(output: string): string {
  // The NUL-delimited path list ends at a blank field. Git can also report directory
  // conflicts only in its following records: count, paths, stable type, human message.
  const fields = output.split('\0')
  const end = fields.indexOf('', 1)
  if (end < 0) return 'Merge conflicts reported by Git.'
  const paths = new Set(fields.slice(1, end))
  for (let i = end + 1; i < fields.length - 1; ) {
    const count = Number(fields[i])
    if (!Number.isSafeInteger(count) || count < 0 || i + count + 2 >= fields.length) break
    const type = i + count + 1
    if (fields[type]?.startsWith('CONFLICT (')) {
      for (const path of fields.slice(i + 1, type)) paths.add(path)
    }
    i = type + 2
  }
  if (!paths.size) return 'Merge conflicts reported by Git.'
  return `Merge conflicts: ${Array.from(paths, (path) => JSON.stringify(path)).join(', ')}.`
}

function decide(): { push: string; staging: string } | undefined {
  const deploy = requireGit(git(['rev-parse', 'HEAD']), 'resolve checked-out deploy/main').trim()
  if (!optedIn(deploy)) {
    console.log(`::notice title=Staging pin disabled::deploy/main has no ${configPath}.`)
    return
  }

  const ref = 'refs/remotes/origin/staging'
  const refs = requireGit(
    git(['for-each-ref', '--count=1', '--format=%(refname) %(objectname)', ref]),
    'resolve origin/staging',
  )
  const staging = refs.startsWith(`${ref} `) ? refs.slice(ref.length + 1).trim() : undefined
  if (!staging) throw new Error(`staging does not exist on origin. ${manualSync}`)
  if (isAncestor(deploy, staging)) {
    console.log(
      `::notice title=Staging pin unchanged::deploy/main ${deploy} is already contained in staging.`,
    )
    return
  }
  if (isAncestor(staging, deploy)) return { push: deploy, staging }

  const merge = git(['merge-tree', '--write-tree', '--name-only', '-z', staging, deploy])
  if (merge.status === 1) throw new Error(`${describeConflicts(merge.text)} ${manualSync}`)
  const tree = requireGit(merge, 'git merge-tree').split('\0', 1)[0]?.trim()
  const deployTree = requireGit(
    git(['rev-parse', `${deploy}^{tree}`]),
    'resolve deploy/main tree',
  ).trim()
  if (tree !== deployTree) {
    throw new Error(
      `The merged tree differs from deploy/main: staging carries content of its own. ${manualSync}`,
    )
  }

  const push = requireGit(
    git(
      [
        'commit-tree',
        deployTree,
        '-p',
        staging,
        '-p',
        deploy,
        '-m',
        `chore(staging): pin deploy/main ${deploy.slice(0, 12)}`,
        '-m',
        `staging: ${staging}\ndeploy/main: ${deploy}`,
      ],
      {
        ...process.env,
        GIT_AUTHOR_NAME: bot,
        GIT_AUTHOR_EMAIL: email,
        GIT_COMMITTER_NAME: bot,
        GIT_COMMITTER_EMAIL: email,
      },
    ),
    'git commit-tree',
  ).trim()
  return { push, staging }
}

try {
  const decision = decide()
  if (decision) {
    const output = process.env.GITHUB_OUTPUT
    if (!output) throw new Error('GITHUB_OUTPUT is required to emit a push decision.')
    appendFileSync(output, `push=${decision.push}\nstaging=${decision.staging}\n`)
  }
} catch (error) {
  const message = (error instanceof Error ? error.message : String(error))
    .replaceAll('%', '%25')
    .replaceAll('\r', '%0D')
    .replaceAll('\n', '%0A')
  console.error(`::error title=Staging pin failed::${message}`)
  process.exitCode = 1
}
