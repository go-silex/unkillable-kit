import { cors } from 'hono/cors'
import { corsAllowlist } from '../lib/session-env'

export const corsMiddleware = cors({
  origin: (origin, c) => {
    const list = corsAllowlist(c.env)
    if (!origin) return list[0]
    return list.includes(origin) ? origin : null
  },
  credentials: true,
  // `traceparent` carries only random ids; the API validates it and decides sampling itself.
  allowHeaders: [
    'Content-Type',
    'Authorization',
    'x-request-id',
    'X-Org-Id',
    'X-Impersonation-Id',
    'traceparent',
  ],
  // SPA must be able to read Retry-After on 429 (credentials + expose).
  exposeHeaders: ['x-request-id', 'Retry-After'],
})
