import { execFileSync } from 'node:child_process'

export function githubApi(root: string, ...args: string[]): unknown {
  const env = { ...process.env }
  delete env.GH_HOST
  delete env.GH_ENTERPRISE_TOKEN
  return JSON.parse(
    execFileSync('gh', ['api', '--hostname', 'github.com', '--method', 'GET', ...args], {
      cwd: root,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }),
  )
}

export function verifiedRepository(root: string, pushUrl: string): string {
  const failure = 'fork repository or unproven non-fork target'
  const match =
    /^(?:https:\/\/github\.com\/|git@github\.com:)([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+?)(?:\.git)?$/.exec(
      pushUrl,
    )
  if (!match) throw new Error(failure)
  const repository = match[1]
  const lower = repository.toLowerCase()
  try {
    const repo = githubApi(root, `repos/${repository}`) as Record<string, unknown> | null
    if (
      repo?.fork === false &&
      typeof repo.full_name === 'string' &&
      repo.full_name.toLowerCase() === lower &&
      typeof repo.html_url === 'string' &&
      repo.html_url.toLowerCase() === `https://github.com/${lower}` &&
      typeof repo.url === 'string' &&
      repo.url.toLowerCase() === `https://api.github.com/repos/${lower}`
    )
      return repository
  } catch {
    /* An unavailable or malformed response cannot prove the repository. */
  }
  throw new Error(failure)
}
