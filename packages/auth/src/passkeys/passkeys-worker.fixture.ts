import type { KitD1Database } from '@kit/db'
import { createBetterAuth } from '../better-auth-factory'
import { createPasskeys } from './passkeys'

// This entry point is bundled only by the workerd integration test.
export default {
  fetch(request: Request, env: { DB: KitD1Database }) {
    const origin = 'https://app.example.test'
    return createBetterAuth({
      database: env.DB,
      secret: 'x'.repeat(40),
      baseURL: origin,
      trustedOrigins: [origin],
      allowPublicSignup: true,
      passkeys: createPasskeys({ rpName: 'Example', origin }),
    }).handler(request)
  },
}
