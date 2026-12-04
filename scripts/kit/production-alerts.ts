import { ConfigError } from '../../packages/production-alerts/src/config'
import { runProductionAlerts } from '../../packages/production-alerts/src/run'
import { readConfigFile } from './production-alerts-config'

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
