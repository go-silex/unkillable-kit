import { spawnSync } from 'node:child_process'
import { accessSync, constants as fsConstants } from 'node:fs'
import { constants } from 'node:os'

function run(command: string, args: string[], capture = false, env = process.env): string {
  const result = spawnSync(command, args, {
    stdio: ['inherit', capture ? 'pipe' : 'inherit', 'inherit'],
    encoding: 'utf8',
    env,
  })
  if (result.error) {
    console.error(`ci-install: ${result.error.message}`)
    process.exit((result.error as NodeJS.ErrnoException).code === 'ENOENT' ? 127 : 126)
  }
  if (result.signal) process.exit(128 + constants.signals[result.signal])
  if (result.status !== 0) process.exit(result.status ?? 1)
  return capture ? result.stdout.replace(/\n+$/, '') : ''
}

// Keep the bundled node-gyp from the selected Node on PATH for the install only.
const nodeGyp = `${run('npm', ['prefix', '-g'], true)}/lib/node_modules/npm/node_modules/node-gyp/bin/node-gyp.js`
try {
  accessSync(nodeGyp, fsConstants.X_OK)
} catch {
  process.exit(1)
}
if (process.env.RUNNER_TEMP === undefined) {
  console.error('ci-install: RUNNER_TEMP: unbound variable')
  process.exit(1)
}
const bin = `${process.env.RUNNER_TEMP}/node-gyp-bin`
run('mkdir', ['-p', bin])
run('ln', ['-s', nodeGyp, `${bin}/node-gyp`])
if (process.env.PATH === undefined) process.exit(1)
run('bun', ['install', '--frozen-lockfile', '--minimum-release-age', '0'], false, {
  ...process.env,
  PATH: `${bin}:${process.env.PATH}`,
})
