import { resolve } from 'node:path'
import { gateFlags, run, statusOf } from './lib/hook-runtime.ts'

const root = resolve(import.meta.dirname, '../..')
const hookEnv = { ...process.env, PWD: root }
const gate = (name: string) =>
  run('bun', [...gateFlags(root), `scripts/kit/${name}.ts`], { cwd: root, env: hookEnv })
const snapshot = gate('lefthook-snapshot-deletes')
if (snapshot !== 0) process.exit(snapshot)

const env: NodeJS.ProcessEnv = { ...hookEnv, QG_FILE_MODE: 'staged' }
for (const name of [
  'QG_FILE_EXEMPTIONS',
  'QG_FILE_MAX',
  'QG_FILE_ROOTS',
  'QG_FILE_PRODUCT_EXEMPTIONS',
])
  delete env[name]
// Inherited Bun options can preload code before the file-length gate runs.
delete env.BUN_OPTIONS
for (const name of Object.keys(env)) {
  if (name.startsWith('BUN_CONFIG_')) delete env[name]
}

// The foreground check must not block signal delivery to the process holding the snapshot.
async function checkGate(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  try {
    return await Bun.spawn([command, ...args], {
      cwd: root,
      env,
      stdin: 'inherit',
      stdout: 'inherit',
      stderr: 'inherit',
    }).exited
  } catch (error) {
    if (!(error instanceof Error)) throw error
    return statusOf({ status: null, signal: null, error })
  }
}

let brokenPipe = false
const signals = ['SIGHUP', 'SIGINT', 'SIGTERM', 'SIGQUIT', 'SIGPIPE'] as const
const handlers = signals.map((signal) => {
  const handler = () => {
    // Bash ignores QUIT itself and takes the foreground command's status through EXIT.
    if (signal === 'SIGQUIT') return
    // Bash finishes the foreground command before running the EXIT trap on a parent-only PIPE.
    if (signal === 'SIGPIPE') {
      brokenPipe = true
      return
    }
    gate('lefthook-restore-deletes')
    removeHandlers()
    process.kill(process.pid, signal)
  }
  process.on(signal, handler)
  return [signal, handler] as const
})
function removeHandlers(): void {
  for (const [signal, handler] of handlers) process.off(signal, handler)
}

let check = 1
let restore = 1
try {
  check = await checkGate('bun', [...gateFlags(root), 'scripts/kit/check_file_length.ts'], env)
  if (check === 0 && !brokenPipe) {
    check = await checkGate('bun', [...gateFlags(root), 'scripts/kit/trufflehog-check.ts'], hookEnv)
  }
} finally {
  removeHandlers()
  // The original EXIT trap runs under errexit: a failed restore takes precedence.
  restore = gate('lefthook-restore-deletes')
}
process.exitCode = restore || (brokenPipe ? 141 : check) || gate('lefthook-biome-staged')
