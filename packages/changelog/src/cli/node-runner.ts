/// <reference types="node" />

import { spawn } from 'node:child_process'
import { once } from 'node:events'

export interface CommandRequest {
  command: string
  args: string[]
  cwd: string
  input?: Uint8Array
  capture?: boolean
}

export interface CommandResult {
  status: number
  output: string
}

export async function runCommand({
  command,
  args,
  cwd,
  input,
  capture,
}: CommandRequest): Promise<CommandResult> {
  const child = spawn(command, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] })
  const output = capture ? [collect(child.stdout), collect(child.stderr)] : []
  if (!capture) {
    child.stdout.pipe(process.stderr, { end: false })
    child.stderr.pipe(process.stderr, { end: false })
  }
  // A child that exits before consuming the pipe must not crash the caller or report success.
  let inputError: Error | undefined
  child.stdin.on('error', (error: Error) => {
    inputError = error
  })
  child.stdin.end(input)
  const [status] = await once(child, 'close')
  if (status === 0 && inputError) throw inputError
  return {
    status: typeof status === 'number' ? status : 1,
    output: output
      .map((get) => get())
      .filter(Boolean)
      .join('\n'),
  }
}

function collect(stream: NodeJS.ReadableStream) {
  let text = ''
  stream.setEncoding('utf8').on('data', (chunk: string) => {
    text += chunk
  })
  return () => text
}
