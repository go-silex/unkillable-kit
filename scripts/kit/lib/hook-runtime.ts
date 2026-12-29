import { type SpawnSyncReturns, spawnSync } from 'node:child_process'
import { constants } from 'node:os'
import { join } from 'node:path'

export type SpawnStatus = Pick<SpawnSyncReturns<unknown>, 'status' | 'signal' | 'error'>

/** Signals the retained hooks install. Callers keep their own handler order and exit status. */
export const hookSignals = ['SIGHUP', 'SIGINT', 'SIGTERM', 'SIGQUIT', 'SIGPIPE'] as const
export type HookSignal = (typeof hookSignals)[number]

export function gateFlags(root: string): string[] {
  return ['--no-env-file', `--config=${join(root, 'config/kit/bunfig.gates.toml')}`, '--no-install']
}

export function statusOf(result: SpawnStatus): number {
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
