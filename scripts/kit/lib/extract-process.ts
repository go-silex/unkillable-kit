import { spawn } from 'node:child_process'
import { constants } from 'node:os'

export class ExitStatus extends Error {
  constructor(readonly code: number) {
    super(`exit ${code}`)
  }
}

const signals = ['SIGINT', 'SIGTERM'] as const
let interrupted: (typeof signals)[number] | undefined

function registerSignal(signal: (typeof signals)[number], cleanup?: () => void) {
  const handler = () => {
    interrupted ??= signal
    if (childPid !== undefined) {
      try {
        process.kill(-childPid, signal)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
      }
      return
    }
    cleanup?.()
    process.exit(128 + constants.signals[signal])
  }
  process.on(signal, handler)
  return handler
}

export async function lifecycleMain(main: () => Promise<void>, cleanup?: () => void) {
  const handlers = signals.map((signal) => registerSignal(signal, cleanup))
  try {
    await main()
  } catch (error) {
    if (!(error instanceof ExitStatus))
      console.error(error instanceof Error ? error.message : error)
    process.exitCode = error instanceof ExitStatus ? error.code : 1
  } finally {
    signals.forEach((signal, i) => {
      process.off(signal, handlers[i])
    })
    cleanup?.()
    if (interrupted) process.exitCode = 128 + constants.signals[interrupted]
  }
}

// Commands run serially; a process group lets signals reach any grandchildren too.
let childPid: number | undefined
export async function command(
  executable: string,
  args: readonly string[],
  {
    cwd,
    env,
    output = 'inherit',
    input,
  }: {
    cwd?: string
    env?: NodeJS.ProcessEnv
    output?: 'inherit' | 'capture' | 'capture-quiet' | 'merge' | 'quiet'
    input?: string
  } = {},
) {
  const child = spawn(
    output === 'merge' ? 'sh' : executable,
    output === 'merge' ? ['-c', 'exec "$@" 2>&1', 'gate', executable, ...args] : args,
    {
      cwd,
      env,
      detached: true,
      stdio: [
        input === undefined ? 'inherit' : 'pipe',
        output === 'capture' || output === 'capture-quiet' || output === 'merge'
          ? 'pipe'
          : output === 'quiet'
            ? 'ignore'
            : 'inherit',
        output === 'quiet' || output === 'capture-quiet' ? 'ignore' : 'inherit',
      ],
    },
  )
  childPid = child.pid
  const { promise, resolve, reject } = Promise.withResolvers<number>()
  child.once('error', reject)
  child.once('close', (code, signal) => {
    if (signal) reject(new ExitStatus(128 + constants.signals[signal]))
    else if (code === 130 || code === 143) reject(new ExitStatus(code))
    else resolve(code ?? 1)
  })
  const chunks: Buffer[] = []
  child.stdout?.on('data', (chunk: Buffer) => chunks.push(chunk))
  child.stdin?.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EPIPE') reject(error)
  })
  child.stdin?.end(input)
  try {
    const code = await promise
    if (interrupted) throw new ExitStatus(128 + constants.signals[interrupted])
    return { code, bytes: Buffer.concat(chunks) }
  } finally {
    childPid = undefined
  }
}

export function pathText(bytes: Buffer): string {
  const name = bytes.toString('utf8')
  if (!Buffer.from(name).equals(bytes)) throw new Error('non-UTF-8 path is not supported')
  return name
}
