import { WorkerEntrypoint } from 'cloudflare:workers'
import { purgeExpiredRateLimits } from '@kit/auth/repos/rate-limit'
import { createDb } from '@kit/db'
import { privateHealthResponse } from '@kit/health'
import { scheduledApplicationAlerts } from '@kit/production-alerts/application'
import { createApp } from './app'
import { schema } from './db/schema'
import type { Env } from './env'
import { consumeQueueMessage, handleScheduledTick } from './jobs/demo-handler'
import { runNotificationMaintenance } from './notifications-delivery/maintenance'

export class Health extends WorkerEntrypoint<Pick<Env, 'ENVIRONMENT'>> {
  fetch(request: Request) {
    return privateHealthResponse(request, 'example-api', this.env.ENVIRONMENT)
  }
}

const app = createApp()

export default {
  fetch: app.fetch,

  async queue(batch: MessageBatch<unknown>, _env: Env, _ctx: ExecutionContext) {
    // Honors disposition; throw retries. Product copies: max_retries + DLQ.
    for (const msg of batch.messages) {
      await consumeQueueMessage(msg)
    }
  },

  async scheduled(controller: ScheduledController, env: Env, _ctx: ExecutionContext) {
    if (controller.cron === '0 * * * *') {
      handleScheduledTick({
        cron: controller.cron,
        scheduledTime: controller.scheduledTime,
      })
      // Retention of rate-limit rows (docs/kit/auth-abuse-response.md § Residual risks, Retention).
      await purgeExpiredRateLimits(createDb(env.DB, schema))
    } else if (controller.cron === '*/5 * * * *') {
      // Independent jobs: a failure of one neither skips nor hides the other. Maintenance runs
      // first so the opt-in alerts never take its share of the invocation's D1 query limit.
      // One rejection is rethrown unchanged; both stay on one AggregateError, still one failure.
      const [maintenance] = await Promise.allSettled([runNotificationMaintenance(env)])
      const [alerts] = await Promise.allSettled([
        scheduledApplicationAlerts(controller, env.DB, env),
      ])
      const reasons = [maintenance, alerts].flatMap((result) =>
        result.status === 'rejected' ? [result.reason] : [],
      )
      if (reasons.length === 1) throw reasons[0]
      if (reasons.length > 1) throw new AggregateError(reasons, 'scheduled jobs failed')
    }
  },
}

export { FlowRunWorkflow } from './flows-run/workflow'
export { NotificationDeliveryWorkflow } from './notifications-delivery/workflow'
