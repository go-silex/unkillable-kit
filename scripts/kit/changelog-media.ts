#!/usr/bin/env bun
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFile, stat } from 'node:fs/promises'
import { runChangelogMedia } from '../../packages/changelog/src/cli/changelog-media'

process.exitCode = await runChangelogMedia(process.argv.slice(2), {
  stat: async (path) => {
    const file = await stat(path)
    return { size: file.size, regular: file.isFile() }
  },
  read: readFile,
  run: async ([command, ...args]) => {
    // Wrangler never receives a terminal; both output streams are diagnostic only.
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    child.stdout.pipe(process.stderr, { end: false })
    child.stderr.pipe(process.stderr, { end: false })
    const [status] = await once(child, 'close')
    return typeof status === 'number' ? status : 1
  },
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
})
