import { ConfigError } from '../../packages/production-alerts/src/config'
import { runProductionAlerts } from '../../packages/production-alerts/src/run'
import { readConfigFile } from './production-alerts-config'

try {
  const result = await runProductionAlerts(readConfigFile(), process.env, {
    now: new Date(),
    fetch,
    dryRun: true,
  })
  for (const error of result.errors) console.error(`::error title=Production alerts::${error}`)
  if (result.errors.length) process.exitCode = 1
  console.log(
    `Production alerts: ${result.signalCount} signal(s) from ${result.checked} configured target(s); dry run; no Slack post.`,
  )
} catch (error) {
  const message = error instanceof ConfigError ? error.message : 'unexpected monitoring failure'
  console.error(`::error title=Production alerts::${message}`)
  process.exitCode = 1
}
