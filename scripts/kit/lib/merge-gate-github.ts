import type { Repo, Writer } from './head-authorization.ts'
import type { Comment } from './head-authorization-core.ts'
import type { GitHubPort, MergerPort } from './merge-gate.ts'

type Options = { baseUrl?: string; orchestrationId?: string }
type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
type Query = Record<string, string | number | undefined>
type Reply<T> = { data: T; status: number; url: string; headers: Record<string, string> }
type Issue = Repo & { issue_number: number }
type CommentId = Repo & { comment_id: number }

export type Reader = GitHubPort & {
  rest: {
    issues: { getComment: (p: CommentId) => Promise<Reply<Comment & { issue_url: string }>> }
  }
}
export type PublicationWriter = Writer & {
  rest: {
    issues: {
      removeLabel: (p: Issue & { name: string }) => Promise<unknown>
      addLabels: (p: Issue & { labels: string[] }) => Promise<unknown>
      updateComment: (p: CommentId & { body: string }) => Promise<unknown>
      deleteComment: (p: CommentId) => Promise<unknown>
    }
  }
}

const JSON_ACCEPT = 'application/vnd.github.v3+json'
const REDIRECTS = new Set([301, 302, 303, 307, 308])

class HttpError extends Error {
  readonly name = 'HttpError'
  constructor(
    message: string,
    readonly status: number,
    response?: Reply<unknown>,
  ) {
    super(message)
    // Available to callers without including the raw response in error serialization.
    if (response) Object.defineProperty(this, 'response', { value: response })
  }
}

// The pinned Octokit expands these route segments as RFC 6570 simple variables.
function segment(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  )
}

const repository = ({ owner, repo }: Repo) => `/repos/${segment(owner)}/${segment(repo)}`
const issue = (p: Issue) => `${repository(p)}/issues/${p.issue_number}`
const comment = (p: CommentId) => `${repository(p)}/issues/comments/${p.comment_id}`

async function responseData(response: Response): Promise<unknown> {
  const header = response.headers.get('content-type') ?? ''
  const [mimetype] = header.split(';', 1)
  const media = mimetype.trim().toLowerCase()
  if (media === 'application/json' || media === 'application/scim+json') {
    const text = await response.text().catch(() => '')
    try {
      return JSON.parse(text)
    } catch {
      return text
    }
  }
  if (!header || media.startsWith('text/') || /;\s*charset\s*=\s*"?utf-8(?:"|\s|;|$)/i.test(header))
    return response.text().catch(() => '')
  return response.arrayBuffer().catch(() => new ArrayBuffer(0))
}

function errorMessage(data: unknown): string {
  if (typeof data === 'string') return data
  if (data instanceof ArrayBuffer) return 'Unknown error'
  if (data && typeof data === 'object' && 'message' in data) {
    const suffix = 'documentation_url' in data ? ` - ${data.documentation_url}` : ''
    const details =
      'errors' in data && Array.isArray(data.errors)
        ? `: ${data.errors.map((value) => JSON.stringify(value)).join(', ')}`
        : ''
    return `${data.message}${details}${suffix}`
  }
  return `Unknown error: ${JSON.stringify(data)}`
}

function isHttpUrl(url: URL) {
  return !(url.username || url.password) && (url.protocol === 'http:' || url.protocol === 'https:')
}

function matchesNoProxy(base: URL, noProxy: string): boolean {
  const host = base.hostname.toUpperCase()
  const port = base.port || (base.protocol === 'https:' ? '443' : '80')
  const hostAndPort = `${host}:${port}`
  for (const entry of noProxy.split(',')) {
    const rule = entry.trim().toUpperCase()
    if (!rule) continue
    if (rule === '*' || rule === host || rule === hostAndPort) return true
    const suffix = rule.startsWith('.') ? rule : `.${rule}`
    if (host.endsWith(suffix) || hostAndPort.endsWith(suffix)) return true
  }
  return false
}

export function proxyFor(base: URL, env: NodeJS.ProcessEnv): string | false {
  // The pinned action always bypasses loopback and never falls back to ALL_PROXY.
  if (/^(?:localhost$|127\.|\[::1\]|\[0:0:0:0:0:0:0:1\])/i.test(base.hostname)) return false
  const raw =
    base.protocol === 'https:'
      ? env.https_proxy || env.HTTPS_PROXY
      : env.http_proxy || env.HTTP_PROXY
  if (!raw) return false
  const noProxy = env.no_proxy || env.NO_PROXY
  if (noProxy && matchesNoProxy(base, noProxy)) return false
  try {
    const parsed = new URL(raw.includes('://') ? raw : `http://${raw}`)
    return parsed.hostname ? parsed.href : false
  } catch {
    return false
  }
}

async function readReply<T>(
  response: Response,
  redact: (value: string) => string,
): Promise<Reply<T>> {
  const status = response.status
  const data = status === 204 || status === 205 ? '' : await responseData(response)
  const reply = { data, status, url: response.url, headers: Object.fromEntries(response.headers) }
  if (status === 304) throw new HttpError('Not modified', status, reply)
  if (status >= 400) throw new HttpError(redact(errorMessage(data)), status, reply)
  // Callers validate decision-sensitive proof fields as before. Only the transport knows the wire is untyped.
  return reply as Reply<T>
}

async function followRedirects(
  url: URL,
  method: HttpMethod,
  headers: Headers,
  payload: string | undefined,
  proxy: false | { url: string; respectNoProxy: false },
): Promise<Response> {
  let [to, verb, body] = [url, method, payload]
  for (let redirects = 0; ; redirects++) {
    const response = await fetch(to, { method: verb, headers, body, redirect: 'manual', proxy })
    const { status } = response
    const location = response.headers.get('location')
    if (!REDIRECTS.has(status) || location === null) return response
    await response.body?.cancel()
    if (redirects >= 20) throw new Error('redirect count exceeded')
    const next = new URL(location, to)
    if (!isHttpUrl(next)) throw new Error('invalid redirect URL')
    if (next.origin !== to.origin) headers.delete('authorization')
    if (status === 303 || (verb === 'POST' && (status === 301 || status === 302))) {
      verb = 'GET'
      body = undefined
      headers.delete('content-type')
    }
    to = next
  }
}

const paginationMetadata = [
  'total_count',
  'total_commits',
  'incomplete_results',
  'repository_selection',
]

function paginatedRows(data: unknown): unknown[] {
  if (!data) return []
  let rows = data
  if (
    typeof rows === 'object' &&
    ('total_count' in rows || 'total_commits' in rows) &&
    !('url' in rows)
  ) {
    const namespace = Object.keys(rows).find((key) => !paginationMetadata.includes(key))
    rows = namespace === undefined ? undefined : Reflect.get(rows, namespace)
  }
  if (!Array.isArray(rows)) throw new Error('invalid paginated GitHub response')
  return rows
}

function transport(token: string, options: Options = {}) {
  const trimmed = token.trim()
  if (!trimmed) throw new Error('GitHub token required')
  const base = (options.baseUrl || 'https://api.github.com').replace(/\/$/, '')
  const api = new URL(base)
  const origin = api.origin
  const proxyUrl = proxyFor(api, process.env)
  // Pin the bypass decision at the API origin, as the action's dispatcher does.
  // Bun otherwise applies its own NO_PROXY matching even to an explicit proxy.
  const proxy = proxyUrl ? { url: proxyUrl, respectNoProxy: false as const } : false
  const graphqlUrl = /\/api\/v3$/.test(base)
    ? base.replace(/\/api\/v3$/, '/api/graphql')
    : `${base}/graphql`
  const orchestration = options.orchestrationId?.trim().replace(/[^a-zA-Z0-9._-]/g, '_')
  const userAgent = `actions/github-script${orchestration ? ` actions_orchestration_id/${orchestration}` : ''}`
  const credential = `${trimmed.split('.').length === 3 ? 'bearer' : 'token'} ${trimmed}`
  const redact = (message: string) => message.replaceAll(trimmed, '[REDACTED]')

  async function request<T>(
    target: string,
    method: HttpMethod,
    body?: object,
    accept = JSON_ACCEPT,
  ): Promise<Reply<T>> {
    const url = new URL(target)
    if (url.origin !== origin || !isHttpUrl(url)) throw new Error('Untrusted GitHub API URL')
    const headers = new Headers({ accept, 'user-agent': userAgent, authorization: credential })
    let payload: string | undefined
    if (body !== undefined) {
      headers.set('content-type', 'application/json; charset=utf-8')
      payload = JSON.stringify(body)
    }
    let response: Response
    try {
      response = await followRedirects(url, method, headers, payload, proxy)
    } catch (error) {
      throw new HttpError(redact(error instanceof Error ? error.message : 'Unknown Error'), 500)
    }
    return readReply<T>(response, redact)
  }

  return {
    get<T>(path: string, query?: Query, format?: string) {
      const parts: string[] = []
      if (query)
        for (const [key, value] of Object.entries(query)) {
          if (value !== undefined) parts.push(`${key}=${encodeURIComponent(value)}`)
        }
      return request<T>(
        `${base}${path}${parts.length ? `?${parts.join('&')}` : ''}`,
        'GET',
        undefined,
        format ? `application/vnd.github.v3.${format}` : JSON_ACCEPT,
      )
    },
    mutate(path: string, method: Exclude<HttpMethod, 'GET'>, body?: object) {
      return request<unknown>(`${base}${path}`, method, body)
    },
    async graphql<T>(query: string, variables: object): Promise<T> {
      const { data, headers } = await request<{ data: T; errors?: { message: string }[] }>(
        graphqlUrl,
        'POST',
        { query, variables },
      )
      if (data.errors) {
        const message = data.errors.map((error) => ` - ${error.message}`).join('\n')
        const error = new Error(
          redact(`Request failed due to following response errors:\n${message}`),
        )
        error.name = 'GraphqlResponseError'
        Object.defineProperties(error, {
          response: { value: data },
          headers: { value: headers },
          data: { value: data.data },
          errors: { value: data.errors },
        })
        throw error
      }
      return data.data
    },
    async paginate<P, R>(
      endpoint: (params: P) => Promise<{ data: unknown; headers?: { link?: string } }>,
      params: P,
    ): Promise<R[]> {
      const rows: R[] = []
      let next: string | undefined
      do {
        try {
          const response = next ? await request<unknown>(next, 'GET') : await endpoint(params)
          // Endpoint types establish the row shape; each consumer still verifies its proof.
          const page = paginatedRows(response.data) as R[]
          rows.push(...page)
          next = /<([^<>]+)>;\s*rel="next"/.exec(response.headers?.link || '')?.[1]
        } catch (error) {
          if (!(error instanceof HttpError) || error.status !== 409) throw error
          break
        }
      } while (next)
      return rows
    },
  }
}

export function createGateReader(token: string, options?: Options): Reader {
  const { get, graphql, paginate } = transport(token, options)
  return {
    graphql,
    paginate,
    rest: {
      actions: {
        getWorkflowRun: (p) => get(`${repository(p)}/actions/runs/${p.run_id}`),
        listWorkflowRunsForRepo: ({ owner, repo, ...query }) =>
          get(`${repository({ owner, repo })}/actions/runs`, query),
        listJobsForWorkflowRunAttempt: ({ owner, repo, run_id, attempt_number, ...query }) =>
          get(
            `${repository({ owner, repo })}/actions/runs/${run_id}/attempts/${attempt_number}/jobs`,
            query,
          ),
      },
      checks: {
        listForRef: ({ owner, repo, ref, ...query }) =>
          get(`${repository({ owner, repo })}/commits/${segment(ref)}/check-runs`, query),
      },
      issues: {
        getComment: (p) => get(comment(p)),
        listComments: ({ owner, repo, issue_number, ...query }) =>
          get(`${issue({ owner, repo, issue_number })}/comments`, query),
      },
      pulls: {
        get: (p) => get(`${repository(p)}/pulls/${p.pull_number}`),
        list: ({ owner, repo, ...query }) => get(`${repository({ owner, repo })}/pulls`, query),
      },
      repos: {
        get: (p) => get(repository(p)),
        getCommit: (p) =>
          get(`${repository(p)}/commits/${segment(p.ref)}`, undefined, p.mediaType.format),
        getCombinedStatusForRef: (p) => get(`${repository(p)}/commits/${segment(p.ref)}/status`),
        getContent: (p) =>
          get(`${repository(p)}/contents/${segment(p.path)}`, { ref: p.ref }, p.mediaType.format),
      },
    },
  }
}

export function createGateWriter(token: string, options?: Options): PublicationWriter {
  const { mutate } = transport(token, options)
  return {
    rest: {
      issues: {
        createComment: (p) => mutate(`${issue(p)}/comments`, 'POST', { body: p.body }),
        deleteComment: (p) => mutate(comment(p), 'DELETE'),
        updateComment: (p) => mutate(comment(p), 'PATCH', { body: p.body }),
        addLabels: (p) => mutate(`${issue(p)}/labels`, 'POST', { labels: p.labels }),
        removeLabel: (p) => mutate(`${issue(p)}/labels/${segment(p.name)}`, 'DELETE'),
      },
    },
  }
}

export function createGateMerger(token: string, options?: Options): MergerPort {
  const { mutate } = transport(token, options)
  return {
    rest: {
      pulls: {
        merge: ({ owner, repo, pull_number, ...body }) =>
          mutate(`${repository({ owner, repo })}/pulls/${pull_number}/merge`, 'PUT', body),
      },
    },
  }
}
