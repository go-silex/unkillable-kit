import { spawnSync } from 'node:child_process'
import { lstatSync, type Stats } from 'node:fs'
import { sep } from 'node:path'

function matchesIndexMode(mode: string, actual: Stats | undefined): boolean {
  if (mode === '120000') return Boolean(actual?.isSymbolicLink())
  if (mode === '160000') return Boolean(actual?.isDirectory())
  return (mode === '100644' || mode === '100755') && Boolean(actual?.isFile())
}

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
  const prefix = Buffer.from(`${root}${sep}`)
  return (record: Buffer) => {
    const tab = record.indexOf(9)
    if (tab < 0 || tab < 11) throw new Error('malformed index entry in Git inventory')
    const path = record.subarray(tab + 1)
    const tag = String.fromCharCode(record[0])
    if (tag === 'S' || /^[a-z]$/.test(tag))
      throw new Error(
        `skip-worktree or assume-unchanged index entry: ${JSON.stringify(path.toString())}`,
      )
    if (record[tab - 1] !== 48)
      throw new Error(`unmerged index entry: ${JSON.stringify(path.toString())}`)
    const mode = record.toString('ascii', 2, 8)
    const full = Buffer.concat([prefix, path])
    const actual = lstatSync(full, { throwIfNoEntry: false })
    if (!matchesIndexMode(mode, actual))
      throw new Error(
        `tracked checkout type differs from index mode ${mode}: ${JSON.stringify(path.toString())}`,
      )
    if (
      mode === '160000' &&
      !lstatSync(Buffer.concat([full, Buffer.from(`${sep}.git`)]), { throwIfNoEntry: false })
    )
      throw new Error(`uninitialized submodule in checkout: ${JSON.stringify(path.toString())}`)
  }
}
