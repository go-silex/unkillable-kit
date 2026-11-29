import { randomUUID } from 'node:crypto'
import { closeSync, fchmodSync, openSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { run } from './self-test'

const CONFIG = '[maintenance]\n\tauto = false\n[gc]\n\tauto = 0\n'

function fileExists(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false
}

function ensureConfig(config: string, env: NodeJS.ProcessEnv): void {
  try {
    if (!fileExists(config)) {
      const prepared = `${config}.${randomUUID()}`
      const fd = openSync(prepared, 'wx', 0o600)
      try {
        try {
          fchmodSync(fd, 0o600)
          writeFileSync(fd, CONFIG)
        } finally {
          closeSync(fd)
        }
        // Publish the complete file without replacing a config created by another harness.
        if (run('ln', [prepared, config], { env }).code !== 0 && !fileExists(config)) {
          run('mv', ['-n', prepared, config], { env })
        }
      } finally {
        rmSync(prepared, { force: true })
      }
    }
    if (!fileExists(config)) throw new Error('not a regular file')
  } catch (cause) {
    throw new Error(`hermetic-git: cannot create ${config}`, { cause })
  }
}

// A hook can export paths to a real repository. Pass only fixture-owned Git settings.
// receive-pack/upload-pack can clear numbered config, so use a global file as well.
export function hermeticGitEnv(source = process.env): NodeJS.ProcessEnv {
  const env = { ...source }
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key]

  const runtime = env.XDG_RUNTIME_DIR || env.TMPDIR || '/tmp'
  // The legacy Bash helper can append includes to its shared file. Do not read it here.
  const config = join(runtime, 'kit-hermetic-git-306.config')
  ensureConfig(config, env)

  env.GIT_CONFIG_NOSYSTEM = '1'
  env.GIT_CONFIG_GLOBAL = config
  env.GIT_CONFIG_KEY_0 = 'maintenance.auto'
  env.GIT_CONFIG_VALUE_0 = 'false'
  env.GIT_CONFIG_KEY_1 = 'gc.auto'
  env.GIT_CONFIG_VALUE_1 = '0'
  env.GIT_CONFIG_COUNT = '2'
  return env
}
