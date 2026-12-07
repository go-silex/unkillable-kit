import { betterAuthOptionsFromEnv } from '@kit/auth'
import { createBetterAuth as createKitBetterAuth, type KitBetterAuth } from '@kit/auth/factory'
import { insertFirstLoginIfAbsent } from '@kit/auth/repos/audit'
import { createDb } from '@kit/db'
import { type Env, schema } from './types'

export function createBetterAuth(
  env: Env,
  baseURL: string,
  db = createDb(env.DB, schema),
): KitBetterAuth {
  return createKitBetterAuth({
    database: env.DB,
    ...betterAuthOptionsFromEnv(env, baseURL),
    onFirstSession: async ({ userId }) => {
      await insertFirstLoginIfAbsent(db, {
        id: crypto.randomUUID(),
        createdAt: Date.now(),
        actorUserId: userId,
        targetId: userId,
        metaJson: '{"method":"session"}',
      })
    },
  })
}
