import { lstatSync, readFileSync } from 'node:fs'
import { CONFIG_PATH, ConfigError, minifyConfig } from '../../packages/production-alerts/src/config'

export function readConfigFile(): string | undefined {
  try {
    const file = lstatSync(CONFIG_PATH)
    if (!file.isFile() || file.size > 16_384) throw new Error('not a small regular file')
    return readFileSync(CONFIG_PATH, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new ConfigError(`${CONFIG_PATH} must be a readable regular file of at most 16 KiB`)
  }
}

if (import.meta.main) {
  try {
    if (process.argv.length !== 2)
      throw new ConfigError('Production alerts config takes no arguments')
    console.log(minifyConfig(readConfigFile()))
  } catch (error) {
    console.error(
      error instanceof ConfigError ? error.message : 'Unexpected config validation failure',
    )
    process.exitCode = 1
  }
}
