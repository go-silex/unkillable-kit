import { spawn } from 'node:child_process'

export type GuardChildResult = { status: number | null; stdout: string; stderr: string }

// The previous Node spawnSync limit was shared across stdout and stderr. Bun's
// spawnSync compatibility layer instead applies maxBuffer to each pipe separately.
const maxBuffer = 65_536

export function runGuardChild(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<GuardChildResult> {
  const { promise, resolve } = Promise.withResolvers<GuardChildResult>()
  const child = spawn('bun', args, { env, stdio: ['ignore', 'pipe', 'pipe'] })
  const stdout: Buffer[] = []
  const stderr: Buffer[] = []
  let size = 0
  let overflow = false
  let spawnError = false
  const collect = (chunks: Buffer[], chunk: Buffer) => {
    if (overflow) return
    // Preserve the first offending byte for stderr diagnostics, but don't retain
    // an unbounded Bun read: its chunks can exceed the old libuv read size.
    const remaining = maxBuffer + 1 - size
    chunks.push(chunk.byteLength <= remaining ? chunk : Buffer.from(chunk.subarray(0, remaining)))
    size += chunk.byteLength
    if (size > maxBuffer) {
      overflow = true
      child.kill()
    }
  }
  child.stdout.on('data', (chunk: Buffer) => collect(stdout, chunk))
  child.stderr.on('data', (chunk: Buffer) => collect(stderr, chunk))
  child.once('error', () => {
    spawnError = true
  })
  child.once('close', (status) =>
    resolve({
      status: overflow || spawnError ? null : status,
      stdout: Buffer.concat(stdout).toString(),
      stderr: Buffer.concat(stderr).toString(),
    }),
  )
  return promise
}
