#!/usr/bin/env bun
import { runChangelogMedia } from '../../packages/changelog/src/cli/changelog-media'
import { runCommand } from '../../packages/changelog/src/cli/node-runner'
import { readMedia } from '../../packages/changelog/src/cli/read-media'
import { resolveWrangler } from '../../packages/changelog/src/cli/wrangler'

process.exitCode = await runChangelogMedia(process.argv.slice(2), {
  read: readMedia,
  resolveWrangler: (configPath) => resolveWrangler(configPath, Bun.JSONC.parse),
  run: runCommand,
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
})
