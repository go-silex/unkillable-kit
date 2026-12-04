export const MAX_TARGETS = 5

export type Cloudflare = { accountId: string; token: string; fetch: typeof fetch }
export type Window = { start: string; end: string }
export type WorkerTarget = { name: string; label: string }
export type DatabaseTarget = { id: string; label: string }

export function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}
