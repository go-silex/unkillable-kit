import { spawnSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { constants } from 'node:os'
import { resolve } from 'node:path'

export const ROOT = realpathSync(resolve(import.meta.dirname, '../../..'))

export function refuse(message: string): never {
  console.error(message)
  process.exit(1)
}

// Older Bun silently ignored --no-env-file, so dotenv could masquerade as build metadata.
export function requireNoDotenvRuntime(): void {
  const version = process.versions.bun
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version ?? '')
  if (match) {
    const [, major, minor, patch] = match.map(Number)
    if (major > 1 || (major === 1 && (minor > 3 || (minor === 3 && patch >= 3)))) return
  }
  refuse(
    `error: refusing — use Bun 1.3.3 or later (found ${version ?? 'no Bun'}); older Bun does not honor --no-env-file.`,
  )
}

export function commandOutput(stdout: string | null): string {
  return (stdout ?? '').replace(/\n+$/, '')
}

export function readGit(root: string, ...args: string[]) {
  return spawnSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  })
}

export function run(command: string, args: string[], cwd: string, capture = false): string {
  const result = spawnSync(command, args, {
    cwd,
    env: { ...process.env, PWD: cwd },
    encoding: 'utf8',
    stdio: ['inherit', capture ? 'pipe' : 'inherit', 'inherit'],
  })
  if (result.error) {
    const missing = 'code' in result.error && result.error.code === 'ENOENT'
    console.error(`${command}: ${missing ? 'command not found' : result.error.message}`)
    process.exit(missing ? 127 : 126)
  }
  if (result.status !== 0) process.exit(result.status ?? 128 + constants.signals[result.signal!])
  return commandOutput(result.stdout)
}

// Showcase entrypoints used a preinstalled $BUN_INSTALL before other PATH entries.
export function useShowcasePath(): void {
  if (!process.env.BUN_INSTALL) {
    if (process.env.HOME === undefined) refuse('error: HOME is unset and BUN_INSTALL is empty.')
    process.env.BUN_INSTALL = `${process.env.HOME}/.bun`
  }
  process.env.PATH = `${process.env.BUN_INSTALL}/bin:${process.env.PATH}`
}
