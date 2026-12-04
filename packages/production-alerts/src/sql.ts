import { type Cloudflare, record, type Window } from './types'

export class AnalyticsError extends Error {}

export async function sqlRows(
  cloudflare: Cloudflare,
  window: Window,
  query: string,
  params: Readonly<Record<string, string | number>>,
): Promise<unknown[]> {
  const response = await cloudflare
    .fetch('https://api.cloudflare.com/client/v4/analytics/sql', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cloudflare.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        query,
        params,
        scope: { accountTag: cloudflare.accountId },
        time_range: window,
      }),
      redirect: 'manual',
      signal: AbortSignal.timeout(8_000),
    })
    .catch(() => {
      throw new AnalyticsError('Cloudflare Analytics SQL unreachable')
    })
  if (!response.ok) throw new AnalyticsError(`Cloudflare Analytics SQL HTTP ${response.status}`)
  const { data, rows, errors } = record(await response.json().catch(() => undefined)) ?? {}
  if (!Array.isArray(data) || rows !== data.length || errors !== undefined)
    throw new AnalyticsError('Cloudflare Analytics SQL returned an invalid answer')
  return data
}
