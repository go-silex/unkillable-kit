import {
  chmodSync,
  closeSync,
  fchmodSync,
  mkdtempSync,
  openSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'

const CONFIG = '[maintenance]\n\tauto = false\n[gc]\n\tauto = 0\n'

const privateDirs: string[] = []

function createConfig(runtime: string): string {
  const prefix = join(runtime, 'kit-hermetic-git-')
  let dir: string | undefined
  try {
    dir = mkdtempSync(prefix)
    chmodSync(dir, 0o700)
    const config = join(dir, 'config')
    const fd = openSync(config, 'wx', 0o600)
    try {
      fchmodSync(fd, 0o600)
      writeFileSync(fd, CONFIG)
    } finally {
      closeSync(fd)
    }
    if (privateDirs.length === 0) {
      process.once('exit', () => {
        for (const dir of privateDirs) rmSync(dir, { recursive: true, force: true })
      })
    }
    privateDirs.push(dir)
    return config
  } catch (cause) {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
    throw new Error(`hermetic-git: cannot create private config under ${runtime}`, { cause })
  }
}

function isolateGit(env: NodeJS.ProcessEnv): void {
  // A hook can export paths to a real repository. Keep only fixture-owned Git settings.
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key]

  // receive-pack/upload-pack can clear numbered config, so use a global file as well.
  env.GIT_CONFIG_GLOBAL = createConfig(env.XDG_RUNTIME_DIR || env.TMPDIR || '/tmp')
  env.GIT_CONFIG_NOSYSTEM = '1'
  env.GIT_CONFIG_KEY_0 = 'maintenance.auto'
  env.GIT_CONFIG_VALUE_0 = 'false'
  env.GIT_CONFIG_KEY_1 = 'gc.auto'
  env.GIT_CONFIG_VALUE_1 = '0'
  env.GIT_CONFIG_COUNT = '2'
}

export function hermeticGitEnv(source = process.env): NodeJS.ProcessEnv {
  const env = { ...source }
  isolateGit(env)
  return env
}

// Like sourcing the Bash helper, importing this module protects implicit child
// environments too. Callers can still build an explicit environment for a fixture.
isolateGit(process.env)
