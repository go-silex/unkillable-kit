import { type ChildProcess, spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { constants } from 'node:os'
import { chomp } from './self-test'

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
export const gateFlags = ['--no-env-file', '--config=config/kit/bunfig.gates.toml', '--no-install']

function decodeUtf8(bytes: Uint8Array, source: string): string {
  try {
    return decoder.decode(bytes)
  } catch {
    throw new Error(`${source}: non-UTF-8 data refused`)
  }
}

export function readUtf8(path: string): string {
  return decodeUtf8(readFileSync(path), path)
}

function signalCode(signal: NodeJS.Signals): number {
  return 128 + constants.signals[signal]
}

export class CommandFailure extends Error {
  constructor(
    readonly code: number,
    readonly signal?: NodeJS.Signals,
  ) {
    super(`Command exited with status ${code}`)
  }
}

type Options = {
  cwd?: string
  env?: NodeJS.ProcessEnv
  capture?: boolean
  quiet?: boolean
  tee?: NodeJS.WritableStream
}

function relaySignal(child: ChildProcess, signal: NodeJS.Signals, fixtureGroup: boolean) {
  if (!fixtureGroup || child.pid === undefined) {
    child.kill(signal)
    return
  }
  try {
    process.kill(-child.pid, signal)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
  }
}

function exitCode(
  status: number | null,
  signal: NodeJS.Signals | null,
  error?: NodeJS.ErrnoException,
) {
  if (signal) return signalCode(signal)
  if (error) return error.code === 'ENOENT' ? 127 : 126
  return status ?? 1
}

export type ProductCommands = ReturnType<typeof productCommands>

export function productCommands(fixtureGroup = false) {
  const children = new Set<ChildProcess>()
  let interruption: NodeJS.Signals | undefined
  const interrupt = (signal: NodeJS.Signals) => {
    interruption ??= signal
    for (const child of children) relaySignal(child, signal, fixtureGroup)
  }
  const interruptInt = () => interrupt('SIGINT')
  const interruptTerm = () => interrupt('SIGTERM')
  process.on('SIGINT', interruptInt)
  process.on('SIGTERM', interruptTerm)
  function checkSignal() {
    if (interruption) throw new CommandFailure(signalCode(interruption), interruption)
  }
  function start(command: string, args: string[], options: Options, pipe?: 'source' | 'target') {
    checkSignal()
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      detached: fixtureGroup,
      stdio: [
        pipe === 'target' ? 'pipe' : 'inherit',
        options.capture || options.tee || pipe === 'source'
          ? 'pipe'
          : options.quiet
            ? 'ignore'
            : 'inherit',
        options.quiet ? 'ignore' : 'inherit',
      ],
    })
    children.add(child)
    const chunks: Buffer[] = []
    if (options.capture) child.stdout?.on('data', (chunk: Buffer) => chunks.push(chunk))
    if (options.tee) {
      child.stdout?.pipe(options.tee)
      child.stdout?.pipe(process.stdout, { end: false })
    }
    let error: NodeJS.ErrnoException | undefined
    child.once('error', (cause) => {
      error = cause
    })
    const { promise: done, resolve } = Promise.withResolvers<{
      code: number
      bytes: Buffer
      signal: NodeJS.Signals | null
    }>()
    child.once('close', (status, signal) => {
      children.delete(child)
      if (error && !options.quiet) console.error(`${command}: ${error.message}`)
      resolve({
        code: exitCode(status, signal, error),
        bytes: Buffer.concat(chunks),
        signal,
      })
    })
    return { child, done }
  }
  async function run(command: string, args: string[], options: Options = {}) {
    const result = await start(command, args, options).done
    checkSignal()
    if (result.signal) throw new CommandFailure(result.code, result.signal)
    return result
  }
  async function checked(command: string, args: string[], options?: Options) {
    const result = await run(command, args, options)
    if (result.code !== 0) throw new CommandFailure(result.code)
    return result.bytes
  }
  return {
    run,
    checked,
    async text(command: string, args: string[], options?: Options) {
      return chomp(decodeUtf8(await checked(command, args, { ...options, capture: true }), command))
    },
    async archive(args: string[], tarArgs: string[]) {
      const source = start('git', args, {}, 'source')
      const target = start('tar', tarArgs, {}, 'target')
      const input = target.child.stdin
      input?.on('error', () => source.child.stdout?.destroy())
      if (input) source.child.stdout?.pipe(input)
      const [left, right] = await Promise.all([source.done, target.done])
      checkSignal()
      if (right.signal && right.signal !== 'SIGPIPE')
        throw new CommandFailure(right.code, right.signal)
      if (left.signal && left.signal !== 'SIGPIPE') throw new CommandFailure(left.code, left.signal)
      if (right.code || left.code) throw new CommandFailure(right.code || left.code)
    },
    close() {
      process.off('SIGINT', interruptInt)
      process.off('SIGTERM', interruptTerm)
      checkSignal()
    },
  }
}
