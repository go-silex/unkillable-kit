import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { runCommand } from './node-runner'

const child = {
  command: process.execPath,
  cwd: process.cwd(),
  capture: true,
}

// Larger than a pipe or socket buffer; the parent cannot flush it if the child never reads.
const unread = new Uint8Array(8 * 1024 * 1024)

describe('runCommand', () => {
  it('delivers exact binary stdin and captures both diagnostic streams', async () => {
    const input = Uint8Array.of(0x00, 0xff, 0x80, 0x0a, 0x41)
    const expected = createHash('sha256').update(input).digest('hex')
    const result = await runCommand({
      ...child,
      args: [
        '-e',
        `const hash = require('node:crypto').createHash('sha256');
         process.stdin.on('data', (chunk) => hash.update(chunk));
         process.stdin.on('end', () => {
           console.log(hash.digest('hex'));
           console.error('diagnostic');
         });`,
      ],
      input,
    })
    expect(result.status).toBe(0)
    expect(result.output.trim().split(/\n+/)).toEqual([expected, 'diagnostic'])
  })

  it('keeps the exit status when a child exits without reading stdin', async () => {
    await expect(
      runCommand({ ...child, args: ['-e', 'process.exit(7)'], input: unread }),
    ).resolves.toEqual({ status: 7, output: '' })
  })

  it('rejects a broken input pipe even when the child exits successfully', async () => {
    await expect(
      runCommand({ ...child, args: ['-e', 'process.exit(0)'], input: unread }),
    ).rejects.toThrow()
  })
})
