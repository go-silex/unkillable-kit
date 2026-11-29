import { type SpawnSyncReturns, spawnSync } from 'node:child_process'
import { constants } from 'node:os'
import { join } from 'node:path'

export function gateFlags(root: string): string[] {
  return ['--no-env-file', `--config=${join(root, 'config/kit/bunfig.gates.toml')}`]
}

export function statusOf(
  result: Pick<SpawnSyncReturns<unknown>, 'status' | 'signal' | 'error'>,
): number {
  if (result.error) {
    console.error(result.error.message)
    if ('code' in result.error && result.error.code === 'ENOENT') return 127
    return 126
  }
  return result.status ?? (result.signal ? 128 + constants.signals[result.signal] : 1)
}

export function run(
  command: string,
  args: string[],
  options?: { cwd?: string; env?: NodeJS.ProcessEnv },
): number {
  return statusOf(spawnSync(command, args, { ...options, stdio: 'inherit' }))
}
