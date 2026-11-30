import { spawn } from 'node:child_process'
import { mkdirSync, rmSync } from 'node:fs'
import { constants } from 'node:os'
import { join } from 'node:path'
import { hermeticGitEnv } from './hermetic-git'
import { createSuite, type SelfTestSuite, tempDir } from './self-test'

// Test cases use synchronous fixture operations. A supervisor owns the temp tree
// and can interrupt the entire fixture process group, including hooks and Git.
export async function lifecycleFixtures(
  entry: string,
  root: string,
  name: string,
  test: (tmp: string, suite: SelfTestSuite, env: NodeJS.ProcessEnv) => void | Promise<void>,
) {
  if (process.argv[2] === '--fixture-worker') {
    const tmp = process.argv[3]
    if (!tmp || process.cwd() !== tmp) throw new Error('fixture worker requires its own cwd')
    const env = hermeticGitEnv()
    env.GIT_ALLOW_PROTOCOL = 'file'
    const suite = createSuite(name)
    try {
      await test(tmp, suite, env)
    } finally {
      await suite.finish()
    }
    return
  }
  const tmp = tempDir('kit-lifecycle-')
  let signal: 'SIGINT' | 'SIGTERM' | undefined
  let relay: ((received: 'SIGINT' | 'SIGTERM') => void) | undefined
  try {
    const home = join(tmp, 'home')
    const cache = join(tmp, 'cache')
    mkdirSync(home)
    mkdirSync(cache)
    const env = hermeticGitEnv({
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: home,
      XDG_RUNTIME_DIR: tmp,
      BUN_INSTALL_CACHE_DIR: cache,
    })
    env.GIT_ALLOW_PROTOCOL = 'file'
    delete env.GITHUB_REPOSITORY
    const worker = spawn(
      process.execPath,
      [
        '--no-env-file',
        `--config=${join(root, 'config/kit/bunfig.gates.toml')}`,
        '--no-install',
        entry,
        '--fixture-worker',
        tmp,
      ],
      { cwd: tmp, env, detached: true, stdio: 'inherit' },
    )
    relay = (received) => {
      signal ??= received
      if (worker.pid !== undefined) {
        try {
          process.kill(-worker.pid, received)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
        }
      }
    }
    process.on('SIGINT', relay)
    process.on('SIGTERM', relay)
    const { promise, resolve, reject } = Promise.withResolvers<number>()
    worker.once('error', reject)
    worker.once('close', (code, received) => {
      const stopped = signal ?? received
      resolve(stopped ? 128 + constants.signals[stopped] : (code ?? 1))
    })
    process.exitCode = await promise
  } finally {
    if (relay) {
      process.off('SIGINT', relay)
      process.off('SIGTERM', relay)
    }
    rmSync(tmp, { recursive: true, force: true })
  }
}
