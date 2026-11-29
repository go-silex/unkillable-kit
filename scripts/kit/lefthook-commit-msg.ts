import { spawnSync } from 'node:child_process'
import { accessSync, constants, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { constants as osConstants, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { gateFlags, statusOf } from './lib/hook-runtime.ts'

const root = realpathSync(resolve(import.meta.dirname, '../..'))
const arg = process.argv[2]
if (arg === undefined) {
  console.error('lefthook-commit-msg: missing message path')
  process.exit(1)
}
const message = arg.startsWith('/') ? arg : `${process.cwd()}/${arg}`
const cwd = mkdtempSync(join(tmpdir(), 'kit-commit-msg.'))
// Keep the scratch cwd until the foreground lint has stopped, including on group signals.
let interrupted = 0
const handlers = (['SIGHUP', 'SIGINT', 'SIGTERM', 'SIGQUIT', 'SIGPIPE'] as const).map((signal) => {
  const handler = () => {
    // Bash ignores QUIT at the wrapper; the foreground command's status decides its outcome.
    if (signal !== 'SIGQUIT') interrupted ||= 128 + osConstants.signals[signal]
  }
  process.on(signal, handler)
  return [signal, handler] as const
})
try {
  const bin = join(root, 'node_modules/.bin/commitlint')
  try {
    accessSync(bin, constants.X_OK)
  } catch {
    console.error('commitlint is not installed (run bun install)')
    process.exitCode = 1
  }
  if (!process.exitCode) {
    // Keep cosmiconfig's meta search away from the Product cwd while preserving Git's lookup.
    const gitDir =
      spawnSync('git', ['-C', root, 'rev-parse', '--absolute-git-dir'], {
        encoding: 'utf8',
        stdio: ['inherit', 'pipe', 'inherit'],
      }).stdout?.replace(/\n+$/, '') ?? ''
    try {
      process.exitCode = await Bun.spawn(
        [
          'bun',
          ...gateFlags(root),
          bin,
          '--cwd',
          root,
          '--config',
          join(root, 'commitlint.config.ts'),
          '--edit',
          message,
        ],
        {
          cwd,
          env: { ...process.env, PWD: cwd, GIT_DIR: gitDir, GIT_WORK_TREE: root },
          stdin: 'inherit',
          stdout: 'inherit',
          stderr: 'inherit',
        },
      ).exited
    } catch (error) {
      if (!(error instanceof Error)) throw error
      process.exitCode = statusOf({ status: null, signal: null, error })
    }
  }
} finally {
  rmSync(cwd, { recursive: true, force: true })
  process.exitCode = interrupted || process.exitCode
  for (const [signal, handler] of handlers) process.off(signal, handler)
}
