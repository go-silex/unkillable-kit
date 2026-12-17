import * as z from 'zod'
import { REQUEST_TIMEOUT_MS, SLACK_API_ORIGIN } from './config'
import { parseRetryAfter, permanent, retryable } from './failures'
import type { SlackFailure } from './types'

/** Every Web API answer: `ok`, and a string `error` when not ok; method fields parse later. */
const envelope = z.looseObject({ ok: z.boolean(), error: z.string().optional() })

/** The only Web API methods the Package calls; the host is fixed. */
export type SlackMethod =
  | 'oauth.v2.access'
  | 'openid.connect.token'
  | 'auth.revoke'
  | 'auth.test'
  | 'users.lookupByEmail'
  | 'users.info'
  | 'conversations.list'
  | 'conversations.info'
  | 'conversations.members'
  | 'conversations.open'
  | 'chat.postMessage'
  | 'conversations.history'
  | 'conversations.replies'
  | 'files.list'
  | 'files.info'

export type SlackCredential =
  | Readonly<{ kind: 'bot'; token: string }>
  | Readonly<{ kind: 'client'; clientId: string; clientSecret: string }>

export type SlackBody =
  Readonly<{ form: Readonly<Record<string, string>> }> | Readonly<{ json: unknown }>

export type SlackResponse =
  | Readonly<{ kind: 'ok'; body: Readonly<Record<string, unknown>> }>
  /** Slack `ok:false` (or HTTP 429): the caller classifies, including authentication codes. */
  | Readonly<{ kind: 'error'; error: string; retryAfterSeconds?: number }>
  | Readonly<{ kind: 'failure'; failure: SlackFailure }>

function authorization(credential: SlackCredential): string {
  if (credential.kind === 'bot') return `Bearer ${credential.token}`
  // RFC 6749 §2.3.1 client_secret_basic: form-encode each part, then base64.
  const pair = `${encodeURIComponent(credential.clientId)}:${encodeURIComponent(credential.clientSecret)}`
  return `Basic ${btoa(pair)}`
}

/**
 * One HTTPS call: fixed origin and method, 10 s timeout, `redirect:'error'`.
 * Thrown fetch errors are dropped (they may carry request details) and become `network_error`;
 * HTTP status and the JSON `ok` field are checked separately.
 */
export async function callSlack(
  fetchImpl: typeof fetch,
  method: SlackMethod,
  credential: SlackCredential,
  body: SlackBody,
  signal?: AbortSignal,
): Promise<SlackResponse> {
  if (signal?.aborted) return { kind: 'failure', failure: retryable('network_error') }
  const json = 'json' in body
  const get = method === 'files.list' || method === 'files.info'
  const query = get && 'form' in body ? `?${new URLSearchParams(body.form)}` : ''
  let response: Response
  try {
    response = await fetchImpl(`${SLACK_API_ORIGIN}/api/${method}${query}`, {
      method: get ? 'GET' : 'POST',
      headers: {
        authorization: authorization(credential),
        ...(get
          ? {}
          : {
              'content-type': json
                ? 'application/json; charset=utf-8'
                : 'application/x-www-form-urlencoded',
            }),
      },
      ...(get
        ? {}
        : { body: json ? JSON.stringify(body.json) : new URLSearchParams(body.form).toString() }),
      redirect: 'error',
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
        : AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  } catch {
    return { kind: 'failure', failure: retryable('network_error') }
  }
  return readResponse(response)
}

async function readResponse(response: Response): Promise<SlackResponse> {
  const status = response.status
  if (status === 429)
    return {
      kind: 'error',
      error: 'ratelimited',
      retryAfterSeconds: parseRetryAfter(response.headers.get('retry-after')),
    }
  if (status === 408 || status >= 500)
    return { kind: 'failure', failure: retryable('provider_unavailable', `http_${status}`) }
  if (status < 200 || status >= 300)
    return { kind: 'failure', failure: permanent('provider_error', `http_${status}`) }
  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    return { kind: 'failure', failure: retryable('invalid_response') }
  }
  const parsed = envelope.safeParse(payload)
  if (!parsed.success) return { kind: 'failure', failure: retryable('invalid_response') }
  if (parsed.data.ok) return { kind: 'ok', body: parsed.data }
  const error = parsed.data.error ?? 'unknown_error'
  if (error !== 'ratelimited') return { kind: 'error', error }
  return {
    kind: 'error',
    error,
    retryAfterSeconds: parseRetryAfter(response.headers.get('retry-after')),
  }
}
