import { spawnSync } from 'node:child_process'
import { accessSync, constants, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { gateFlags, run } from './lib/hook-runtime.ts'

const root = realpathSync(resolve(import.meta.dirname, '../..'))
const arg = process.argv[2]
if (arg === undefined) {
  console.error('lefthook-commit-msg: missing message path')
  process.exit(1)
}
const message = arg.startsWith('/') ? arg : `${process.env.PWD ?? process.cwd()}/${arg}`
const cwd = mkdtempSync(join(tmpdir(), 'kit-commit-msg.'))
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
    process.exitCode = run(
      'bun',
      [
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
      },
    )
  }
} finally {
  rmSync(cwd, { recursive: true, force: true })
}
