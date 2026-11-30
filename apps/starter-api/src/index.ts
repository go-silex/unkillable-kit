import { purgeExpiredRateLimits } from '@kit/auth/repos/rate-limit'
import { createSiteFetch } from '@kit/core'
import { createDb } from '@kit/db'
import { createApp } from './app'
import { type Env, schema } from './platform/types'

const app = createApp()

export default {
  fetch: createSiteFetch<Env & { ASSETS?: Fetcher }, ExecutionContext>({
    api: (request, env, ctx) => app.fetch(request, env, ctx),
    assets: (env) => env.ASSETS,
  }),

  // Hourly `[triggers]` Cron: retention of the rate-limit rows the Better Auth throttle writes
  // (docs/kit/auth-abuse-response.md § Residual risks, Retention).
  async scheduled(_controller: ScheduledController, env: Env) {
    await purgeExpiredRateLimits(createDb(env.DB, schema))
  },
}
