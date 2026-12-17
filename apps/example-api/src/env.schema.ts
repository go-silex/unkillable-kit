/**
 * Worker string-env SSoT (Zod).
 *
 * Bindings (DB, BUCKET) are Cloudflare resources — not in .dev.vars.
 * String keys must be documented in apps/example-api/.dev.vars.example.
 *
 * Live session secret is BETTER_AUTH_SECRET (getBetterAuthSecret).
 * Inventory + env:check must use this module, not a freehand Env type.
 */
import * as z from 'zod'

/** D1 / R2 / Email / Queues / Workflows / version metadata — wrangler only, never .dev.vars. */
export const WORKER_BINDINGS = [
  'DB',
  'BUCKET',
  'EMAIL',
  'DEMO_QUEUE',
  'FLOW_RUN',
  'NOTIFICATION_DELIVERY',
  'CF_VERSION_METADATA',
] as const
/**
 * Secrets + plain vars available on `c.env` as strings.
 * All optional at the type level; production requirements live in getBetterAuthSecret / deploy.
 */
const workerStringEnvSchema = z.object({
  PRESIGN_MODE: z.enum(['mock', 's3']).optional(),
  /** development | test | production | staging */
  ENVIRONMENT: z.string().optional(),
  /** Comma-separated browser origins for CORS + credentials. */
  CORS_ORIGINS: z.string().optional(),
  DEMO_USER_EMAIL: z.string().optional(),
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.string().optional(),
  /** Override session cookie name (default kit_session). */
  SESSION_COOKIE_NAME: z.string().optional(),
  /** Better Auth secret (min 32) — required outside development|test. */
  BETTER_AUTH_SECRET: z.string().optional(),
  /** Public app URL for Better Auth baseURL (e.g. http://localhost:8787). */
  BETTER_AUTH_URL: z.string().optional(),
  /**
   * When `true`, Better Auth public email sign-up is enabled
   * (SPA `/sign-up` follows `GET /health.allowPublicSignup`).
   * Default off (disableSignUp) — seed / invite / admin-only. Product forks opt in.
   */
  ALLOW_PUBLIC_SIGNUP: z.string().optional(),
  /** When `true`, the native email/password routes are not served. */
  DISABLE_PASSWORD_AUTH: z.string().optional(),
  /**
   * Email transport (ADR-0004): log | cf | resend.
   * development|test defaults to log when unset; staging|production must set cf|resend.
   */
  EMAIL_TRANSPORT: z.string().optional(),
  /**
   * From address for cf/resend.
   * Staging: must be @example.com (or EMAIL_FROM_DOMAIN). Prod: onboarded product domain.
   */
  EMAIL_FROM: z.string().optional(),
  /** Optional display name for From. */
  EMAIL_FROM_NAME: z.string().optional(),
  /**
   * Comma-separated recipient domains allowed to receive mail (exact match).
   * Required on staging when EMAIL_TRANSPORT=cf|resend. Optional pin on production.
   * Example: `example.com,client-acme.test`
   */
  EMAIL_ALLOW_DOMAINS: z.string().optional(),
  /**
   * Domain required for EMAIL_FROM. Staging defaults to `example.com` when unset.
   * Production: only enforced when set.
   */
  EMAIL_FROM_DOMAIN: z.string().optional(),
  /** Resend API key when EMAIL_TRANSPORT=resend (escape hatch). */
  RESEND_API_KEY: z.string().optional(),
  /**
   * Comma-separated model ids minted into flows grants (ADR-0005 D2).
   * Unset or blank is an empty allowlist: infer plans fail check. Not a secret.
   */
  FLOW_ALLOWED_MODELS: z.string().optional(),
  /**
   * AI Gateway id that owns the dynamic routes. Not a provider key.
   * Unset fails the live infer port closed.
   */
  AI_GATEWAY_ID: z.string().optional(),
  /**
   * Comma-separated profile names (`name` or `name:nolog`). Not a secret.
   * Each name is the dynamic route segment. Unset is an empty list.
   */
  AI_INFER_PROFILES: z.string().optional(),
  /** Positive integer days; defaults to 90 at maintenance time. */
  NOTIFICATIONS_RETENTION_DAYS: z.string().optional(),
  /** Positive integer days; defaults to 30 at maintenance time. */
  NOTIFICATION_DELIVERIES_RETENTION_DAYS: z.string().optional(),
  /** HTTPS origin used to build the two Slack redirect URIs. Not a secret. */
  SLACK_PUBLIC_ORIGIN: z.string().optional(),
  /** Slack app client id. Not a token. */
  SLACK_CLIENT_ID: z.string().optional(),
  /** Slack app client secret. */
  SLACK_CLIENT_SECRET: z.string().optional(),
  /** Expected Slack app id. Not a token. */
  SLACK_APP_ID: z.string().optional(),
  /** Stable deployment id mixed into Slack ciphertext. Not a secret. */
  SLACK_DEPLOYMENT_ID: z.string().optional(),
  /** Current AES-256-GCM key id. Not a secret. */
  SLACK_KEY_ID: z.string().optional(),
  /** Current AES-256-GCM key, standard base64, 32 bytes. */
  SLACK_KEY: z.string().optional(),
  /** Previous key id, kept only for decrypt. */
  SLACK_KEY_PREVIOUS_ID: z.string().optional(),
  /** Previous AES-256-GCM key, standard base64, 32 bytes. */
  SLACK_KEY_PREVIOUS: z.string().optional(),
  /**
   * OTLP/HTTP JSON logs URL ending in `/v1/logs` for `kit.exception` records (HTTPS, or
   * loopback HTTP locally).
   * Unset together with OBSERVABILITY_OTLP_KEY: no export. Not a secret.
   */
  OBSERVABILITY_OTLP_LOGS_ENDPOINT: z.string().optional(),
  /** Server-only `otlp_` ingest key for that endpoint. Never sent to the browser. */
  OBSERVABILITY_OTLP_KEY: z.string().optional(),
  /** When `true` and export is configured, the session-guarded browser relays accept data. */
  OBSERVABILITY_BROWSER_INTAKE: z.string().optional(),
  /**
   * OTLP/HTTP JSON traces URL ending in `/v1/traces` (HTTPS, or loopback HTTP locally). Set with
   * OBSERVABILITY_OTLP_KEY to record request traces; unset: no tracing. Not a secret.
   */
  OBSERVABILITY_OTLP_TRACES_ENDPOINT: z.string().optional(),
  /** Share of traces recorded, `0` to `1`; default `0.1`. Not a secret. */
  OBSERVABILITY_TRACE_SAMPLE_RATIO: z.string().optional(),
  /** Comma-separated origins that receive `traceparent` on traced outbound calls. */
  OBSERVABILITY_TRACE_PROPAGATE_ORIGINS: z.string().optional(),
  /**
   * Server-side JSON for the opt-in scheduled application alerts (docs/kit/observability.md
   * § Scheduled application alerts). Unset: the evaluation does nothing. Not a secret.
   */
  APPLICATION_ALERTS_CONFIG: z.string().optional(),
  /** `true` evaluates and renders without writing state or sending. */
  APPLICATION_ALERTS_DRY_RUN: z.string().optional(),
  /** Slack bot token that posts the application alerts. Secret. */
  APPLICATION_ALERTS_SLACK_TOKEN: z.string().optional(),
  /** Slack channel ID (`C…` or `G…`) that receives them. */
  APPLICATION_ALERTS_SLACK_CHANNEL: z.string().optional(),
})

export type WorkerStringEnv = z.infer<typeof workerStringEnvSchema>

/** Ordered keys for env:check / docs. */
export const WORKER_STRING_ENV_KEYS = Object.keys(
  workerStringEnvSchema.shape,
) as (keyof WorkerStringEnv)[]
