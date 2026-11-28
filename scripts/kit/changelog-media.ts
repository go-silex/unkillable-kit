#!/usr/bin/env bun
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFile, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { runChangelogMedia } from '../../packages/changelog/src/cli/changelog-media'

process.exitCode = await runChangelogMedia(process.argv.slice(2), {
  execPath: process.execPath,
  path: { dirname, resolve },
  stat: async (path) => {
    const file = await stat(path)
    return { size: file.size, regular: file.isFile() }
  },
  read: readFile,
  resolveWrangler: (cwd) => createRequire(join(cwd, 'noop.js')).resolve('wrangler/package.json'),
  run: async ({ command, args, cwd, input, capture }) => {
    // Wrangler never receives a terminal or writes directly to our stdout.
    const child = spawn(command, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] })
    let output = ''
    if (capture) {
      for (const stream of [child.stdout, child.stderr]) {
        stream.setEncoding('utf8').on('data', (chunk: string) => {
          output += chunk
        })
      }
    } else {
      child.stdout.pipe(process.stderr, { end: false })
      child.stderr.pipe(process.stderr, { end: false })
    }
    // A child that exits before consuming the pipe must not crash the shim or report success.
    let inputError: Error | undefined
    child.stdin.on('error', (error: Error) => {
      inputError = error
    })
    child.stdin.end(input)
    const [status] = await once(child, 'close')
    if (status === 0 && inputError) throw inputError
    return { status: typeof status === 'number' ? status : 1, output }
  },
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
})
