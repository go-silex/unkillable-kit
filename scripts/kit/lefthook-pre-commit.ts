import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { gateFlags, run, statusOf } from './lib/hook-runtime.ts'
import { materializeStaged } from './lib/lefthook-snapshot.ts'

const root = resolve(import.meta.dirname, '../..')
const scratch = mkdtempSync(join(tmpdir(), 'kit-pre-commit-'))
const index = join(scratch, 'index')
const snapshot = join(scratch, 'tree')
const hookEnv = { ...process.env, PWD: root }
const git = (args: string[], env: NodeJS.ProcessEnv = hookEnv) =>
  spawnSync('git', args, {
    cwd: root,
    env,
    stdio: ['ignore', 'pipe', 'inherit'],
    maxBuffer: Infinity,
  })
const temporary = { ...hookEnv, GIT_INDEX_FILE: index }
const gitLink = join(scratch, 'git-dir')
const gate = (name: string, env: NodeJS.ProcessEnv, args: string[] = []) =>
  run('bun', [...gateFlags(root), `scripts/kit/${name}.ts`, ...args], { cwd: root, env })
const env: NodeJS.ProcessEnv = {
  ...temporary,
  GIT_DIR: gitLink,
  GIT_WORK_TREE: snapshot,
  QG_FILE_MODE: 'staged',
}
for (const name of [
  'QG_FILE_EXEMPTIONS',
  'QG_FILE_MAX',
  'QG_FILE_ROOTS',
  'QG_FILE_PRODUCT_EXEMPTIONS',
])
  delete env[name]
delete env.BUN_OPTIONS
for (const name of Object.keys(env)) if (name.startsWith('BUN_CONFIG_')) delete env[name]

async function checkGate(
  command: string,
  args: string[],
  childEnv: NodeJS.ProcessEnv,
): Promise<number> {
  try {
    return await Bun.spawn([command, ...args], {
      cwd: root,
      env: childEnv,
      stdin: 'inherit',
      stdout: 'inherit',
      stderr: 'inherit',
    }).exited
  } catch (error) {
    if (!(error instanceof Error)) throw error
    return statusOf({ status: null, signal: null, error })
  }
}

let brokenPipe = false
const signals = ['SIGHUP', 'SIGINT', 'SIGTERM', 'SIGQUIT', 'SIGPIPE'] as const
const handlers = signals.map((signal) => {
  const handler = () => {
    if (signal === 'SIGQUIT') return
    if (signal === 'SIGPIPE') {
      brokenPipe = true
      return
    }
    removeHandlers()
    rmSync(scratch, { recursive: true, force: true })
    process.kill(process.pid, signal)
  }
  process.on(signal, handler)
  return [signal, handler] as const
})
function removeHandlers(): void {
  for (const [signal, handler] of handlers) process.off(signal, handler)
}
function changed(): number {
  console.error('index changed during pre-commit; review and commit again')
  return 1
}

async function preCommit(): Promise<number> {
  const indexPath = git(['rev-parse', '--git-path', 'index'])
  const indexStatus = statusOf(indexPath)
  if (indexStatus) return indexStatus
  const rawPath = indexPath.stdout.subarray(0, indexPath.stdout.length - 1)
  const liveIndex = rawPath[0] === 47 ? rawPath : Buffer.concat([Buffer.from(`${root}/`), rawPath])
  copyFileSync(liveIndex, index)
  const start = git(['write-tree'], temporary)
  const treeStatus = statusOf(start)
  if (treeStatus) return treeStatus
  const gitDir = git(['rev-parse', '--absolute-git-dir'])
  const dirStatus = statusOf(gitDir)
  if (dirStatus) return dirStatus
  symlinkSync(gitDir.stdout.subarray(0, gitDir.stdout.length - 1), gitLink)
  mkdirSync(snapshot)
  const checkout = git(['checkout-index', '--all', `--prefix=${snapshot}/`], temporary)
  let check = statusOf(checkout) || materializeStaged(root, snapshot, temporary)
  if (!check) {
    symlinkSync(gitLink, join(snapshot, '.git'))
    check = gate('lefthook-biome-staged', env, [snapshot])
  }
  if (!check)
    check = await checkGate('bun', [...gateFlags(root), 'scripts/kit/check_file_length.ts'], env)
  if (!(check || brokenPipe)) {
    check = await checkGate(
      'bun',
      [...gateFlags(root), 'scripts/kit/trufflehog-check.ts', '--staged-root', snapshot],
      temporary,
    )
  }
  if (!(check || brokenPipe)) {
    const currentIndex = join(scratch, 'current-index')
    copyFileSync(liveIndex, currentIndex)
    const current = git(['write-tree'], { ...hookEnv, GIT_INDEX_FILE: currentIndex })
    check = statusOf(current) || (current.stdout.equals(start.stdout) ? 0 : changed())
  }
  return brokenPipe ? 141 : check
}

try {
  process.exitCode = await preCommit()
} finally {
  removeHandlers()
  rmSync(scratch, { recursive: true, force: true })
}
