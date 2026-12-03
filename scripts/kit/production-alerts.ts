import { lstatSync, readFileSync } from 'node:fs'
import { CONFIG_PATH, ConfigError } from './production-alerts/config'
import { runProductionAlerts } from './production-alerts/run'

function readConfigFile(): string | undefined {
  try {
    const file = lstatSync(CONFIG_PATH)
    if (!file.isFile() || file.size > 16_384) throw new Error('not a small regular file')
    return readFileSync(CONFIG_PATH, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new ConfigError(`${CONFIG_PATH} must be a readable regular file of at most 16 KiB`)
  }
}

try {
  const dryRun = process.env.GITHUB_EVENT_NAME === 'workflow_dispatch'
  const result = await runProductionAlerts(readConfigFile(), process.env, {
    now: new Date(),
    fetch,
    dryRun,
  })
  for (const error of result.errors) console.error(`::error title=Production alerts::${error}`)
  if (result.errors.length) process.exitCode = 1
  const delivery = result.posted
    ? 'posted to Slack'
    : dryRun
      ? 'dry run; no Slack post'
      : 'no Slack post'
  console.log(
    `Production alerts: ${result.signalCount} signal(s) from ${result.checked} configured target(s); ${delivery}.`,
  )
} catch (error) {
  const message = error instanceof ConfigError ? error.message : 'unexpected monitoring failure'
  console.error(`::error title=Production alerts::${message}`)
  process.exitCode = 1
}
