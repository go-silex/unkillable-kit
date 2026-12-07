import { spawnSync } from 'node:child_process'

/** Refuse an incomplete checkout before a content scanner can report success. */
export function checkoutGuard(root: string, git: string, env: NodeJS.ProcessEnv) {
  const config = spawnSync(git, ['config', '--bool', '--get', 'core.sparseCheckout'], {
    cwd: root,
    env,
    encoding: 'utf8',
  })
  if (config.error || (config.status !== 0 && config.status !== 1) || config.stderr)
    throw new Error(
      `cannot inspect sparse checkout configuration: ${config.error?.message ?? config.stderr.trim()}`,
    )
  const sparse = config.stdout.trim()
  if (
    (config.status === 0 && sparse !== 'true' && sparse !== 'false') ||
    (config.status === 1 && sparse)
  )
    throw new Error('invalid sparse checkout configuration response')
  if (sparse === 'true') throw new Error('sparse checkout is configured; restore the full checkout')
  return (record: Buffer) => {
    const tab = record.indexOf(9)
    if (tab < 0 || tab < 11) throw new Error('malformed index entry in Git inventory')
    const path = record.subarray(tab + 1)
    const tag = String.fromCharCode(record[0])
    if (tag === 'S' || /^[a-z]$/.test(tag))
      throw new Error(
        `skip-worktree or assume-unchanged index entry: ${JSON.stringify(path.toString())}`,
      )
  }
}
