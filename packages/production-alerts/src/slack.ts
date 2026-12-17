import { record } from './types'

/**
 * Outcome of one `chat.postMessage` call:
 * - `confirmed`: Slack answered `ok: true`; the message was posted.
 * - `refused`: Slack answered without posting it (`ok: false`, a redirect or another 4xx).
 * - `ambiguous`: no definite answer (network error, timeout, 5xx or an unreadable body); the
 *   message may or may not have been posted.
 */
export type SlackOutcome = 'confirmed' | 'refused' | 'ambiguous'

export type SlackDestination = { token: string; channel: string }

const SLACK_TIMEOUT_MS = 8_000

/** Posts one plain-text message to a Slack channel; never throws and never retries. */
export async function postSlackMessage(
  fetch: typeof globalThis.fetch,
  destination: SlackDestination,
  text: string,
): Promise<SlackOutcome> {
  let response: Response
  try {
    response = await fetch('https://slack.com/api/chat.postMessage', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${destination.token}`,
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify({
        channel: destination.channel,
        text,
        unfurl_links: false,
        unfurl_media: false,
      }),
      redirect: 'manual',
      signal: AbortSignal.timeout(SLACK_TIMEOUT_MS),
    })
  } catch {
    return 'ambiguous'
  }
  if (response.status >= 500) return 'ambiguous'
  if (!response.ok) return 'refused'
  let body: unknown
  try {
    body = await response.json()
  } catch {
    return 'ambiguous'
  }
  const reply = record(body)
  if (reply?.ok === true) return 'confirmed'
  // Slack documents that these errors can follow partial execution: the post may exist.
  if (reply?.ok !== false || Object.hasOwn(UNCERTAIN_ERRORS, String(reply.error)))
    return 'ambiguous'
  return 'refused'
}

const UNCERTAIN_ERRORS: Record<string, true> = {
  internal_error: true,
  fatal_error: true,
  service_unavailable: true,
}
