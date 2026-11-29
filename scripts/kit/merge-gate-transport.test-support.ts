import assert from 'node:assert/strict'
import contract from './merge-gate-transport.fixture.json'

const accept = {
  raw: 'application/vnd.github.v3.raw',
  sha: 'application/vnd.github.v3.sha',
}

type ListBody<R> =
  | R[]
  | { total_count: number; workflow_runs: R[] }
  | { total_count: number; jobs: R[] }
  | { total_count: number; check_runs: R[] }
  | ''

function unwrap<R>(data: ListBody<R>) {
  if (data === '') return []
  if (Array.isArray(data)) return data
  if ('workflow_runs' in data) return data.workflow_runs
  if ('jobs' in data) return data.jobs
  return data.check_runs
}

function firstPage(params: unknown) {
  if (params && typeof params === 'object' && 'page' in params && typeof params.page === 'number')
    return params.page
  return 1
}

export async function paginatePages<P, R>(
  endpoint: (params: P & { page: number }) => Promise<{
    data: ListBody<R>
    headers?: { link?: string }
  }>,
  params: P,
): Promise<R[]> {
  return collectPages(`https://fixture.invalid?page=${firstPage(params)}`, (url) => {
    const next = new URL(url).searchParams.get('page')
    assert.ok(next, 'fixture Link must identify the next page')
    return endpoint({ ...params, page: Number(next) })
  })
}

async function collectPages<R>(
  first: string,
  request: (url: string) => Promise<{ data: ListBody<R>; headers?: { link?: string } }>,
) {
  const items: R[] = []
  let url: string | undefined = first
  while (url) {
    try {
      const { data, headers } = await request(url)
      items.push(...unwrap(data))
      url = headers?.link?.match(/<([^<>]+)>;\s*rel="next"/)?.[1]
    } catch (error) {
      if (error instanceof Error && 'status' in error && error.status === 409) return items
      throw error
    }
  }
  return items
}

export function graphqlData<T>(
  envelope: { data: T; errors?: { message: string }[] },
  headers?: Record<string, string>,
) {
  const { data, errors } = envelope
  if (errors) {
    const error = new Error(
      `Request failed due to following response errors:\n${errors.map(({ message }) => ` - ${message}`).join('\n')}`,
    )
    throw Object.assign(error, {
      name: 'GraphqlResponseError',
      response: envelope,
      headers,
      errors,
      data,
    })
  }
  return data
}

export function responseData(contentType: string, body: string): unknown {
  const mimeType = contentType.split(';', 1)[0].trim().toLowerCase()
  if (mimeType === 'application/json' || mimeType === 'application/scim+json') {
    try {
      return JSON.parse(body)
    } catch {
      return body
    }
  }
  if (!mimeType || mimeType.startsWith('text/') || /;\s*charset\s*=\s*"?utf-8/i.test(contentType))
    return body
  return new TextEncoder().encode(body).buffer
}

export function assertMediaType(format: 'raw' | 'sha', mediaType: { format?: string } | undefined) {
  assert.equal(mediaType?.format, format, `this endpoint requires Accept: ${accept[format]}`)
}

// Each case is a public client call plus scripted loopback responses and observations
// from the unmodified pinned action. The candidate adapter can reuse the same corpus.
type Endpoint = keyof typeof routes
type Params = Record<string, number | string | { format: string }>
type Operation =
  | { kind: 'rest' | 'paginate'; endpoint: Endpoint; params: Params }
  | { kind: 'graphql'; query: string; variables: Record<string, unknown> }
type Reply = { close: true } | { status: number; headers: Record<string, string>; body: string }
type Request = { method: string; url: string; headers: Record<string, string>; body: string }
type WireInput = {
  id: string
  client: 'read' | 'writer'
  basePath: string
  operation: Operation
  replies: Reply[]
}

const routes = {
  'pulls.get': '/pulls/{pull_number}',
  'pulls.merge': '/pulls/{pull_number}/merge',
  'pulls.list': '/pulls',
  'repos.getContent': '/contents/{path}',
  'repos.getCommit': '/commits/{ref}',
  'actions.listWorkflowRunsForRepo': '/actions/runs',
  'actions.listJobsForWorkflowRunAttempt': '/actions/runs/{run_id}/attempts/{attempt_number}/jobs',
  'checks.listForRef': '/commits/{ref}/check-runs',
}

function initialRequest({ client, basePath, operation }: WireInput): Request {
  const base = `{{origin}}${basePath}`
  const headers: Record<string, string> = {
    accept: 'application/vnd.github.v3+json',
    'accept-encoding': 'gzip, deflate',
    'accept-language': '*',
    authorization: `token fixture-${client === 'writer' ? 'writer' : 'reader'}`,
    connection: 'keep-alive',
    host: '{{host}}',
    'sec-fetch-mode': 'cors',
    'user-agent': 'actions/github-script octokit-core.js/7.0.6',
  }
  if (operation.kind === 'graphql') {
    headers['content-type'] = 'application/json; charset=utf-8'
    return {
      method: 'POST',
      url: `${base.replace(/\/api\/v3\/?$/, '/api')}/graphql`,
      headers,
      body: JSON.stringify({ query: operation.query, variables: operation.variables }),
    }
  }
  const { mediaType, ...params } = operation.params
  if (typeof mediaType === 'object' && (mediaType.format === 'raw' || mediaType.format === 'sha'))
    headers.accept = accept[mediaType.format]
  const route = `/repos/{owner}/{repo}${routes[operation.endpoint]}`.replace(
    /\{(\w+)\}/g,
    (_, key: string) => {
      const value = params[key]
      assert.ok(
        typeof value === 'string' || typeof value === 'number',
        `missing path parameter ${key}`,
      )
      delete params[key]
      return encodeURIComponent(value)
    },
  )
  if (operation.endpoint === 'pulls.merge') {
    headers['content-type'] = 'application/json; charset=utf-8'
    return { method: 'PUT', url: base + route, headers, body: JSON.stringify(params) }
  }
  const query = Object.entries(params).map(
    ([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`,
  )
  return {
    method: 'GET',
    url: base + route + (query.length ? `?${query.join('&')}` : ''),
    headers,
    body: '',
  }
}

function restResponse(reply: Exclude<Reply, { close: true }>, url: string) {
  const { status, headers, body } = reply
  const data =
    status === 204 || status === 205 ? '' : responseData(headers['content-type'] ?? '', body)
  const response = { status, url, headers, data }
  if (status === 304 || status >= 400) {
    let message: string
    if (status === 304) message = 'Not modified'
    else if (data && typeof data === 'object' && 'message' in data) message = String(data.message)
    else message = String(data)
    throw Object.assign(new Error(message), { name: 'HttpError', status, response })
  }
  return response
}

async function replayFixture(input: WireInput, requests: Request[]) {
  async function request(initial: Request) {
    let next = initial
    while (true) {
      const reply = input.replies[requests.length]
      requests.push({
        ...next,
        headers: next.body
          ? { ...next.headers, 'content-length': String(Buffer.byteLength(next.body)) }
          : next.headers,
      })
      assert.ok(reply, `${input.id}: unexpected request ${next.method} ${next.url}`)
      if ('close' in reply) {
        throw Object.assign(new Error('other side closed'), {
          name: 'HttpError',
          status: 500,
          cause: {
            name: 'TypeError',
            message: 'fetch failed',
            cause: { name: 'SocketError', message: 'other side closed', code: 'UND_ERR_SOCKET' },
          },
        })
      }
      if (reply.status === 302 && reply.headers.location) {
        next = { ...next, url: reply.headers.location }
        continue
      }
      return restResponse(reply, next.url)
    }
  }
  const first = initialRequest(input)
  const fixtureOrigin = 'https://fixture.invalid'
  try {
    if (input.operation.kind === 'paginate') {
      const value = await collectPages(first.url, async (url) => {
        const expanded = url
          .replace('{{origin}}', fixtureOrigin)
          .replace('{{linkedOrigin}}', 'https://linked.fixture.invalid')
        if (new URL(expanded).origin !== fixtureOrigin)
          throw new Error('Cross-origin pagination URL')
        const { data, headers } = await request({ ...first, url })
        return { data: data as ListBody<unknown>, headers }
      })
      return { value }
    }
    const result = await request(first)
    if (input.operation.kind === 'graphql')
      return {
        value: graphqlData(result.data as Parameters<typeof graphqlData>[0], result.headers),
      }
    return { value: result }
  } catch (error) {
    if (!(error instanceof Error)) throw error
    return {
      error: {
        ...Object.fromEntries(Object.entries(error)),
        name: error.name,
        message: error.message,
      },
    }
  }
}

export const transportDecisionFailures = (['403', '429', '503', 'network'] as const).map((kind) => {
  const read = contract.cases.find(({ id }) => id === `read-${kind}`)
  const writer = contract.cases.find(({ id }) => id === `writer-${kind}`)
  const status = read?.outcome.error?.status
  assert.equal(status, kind === 'network' ? 500 : Number(kind))
  assert.ok(typeof status === 'number')
  assert.equal(writer?.outcome.error?.status, status)
  assert.equal(read?.requests.length, 1)
  assert.equal(writer?.requests.length, 1)
  return { kind, status }
})

export async function checkTransportFixtures() {
  for (const fixture of contract.cases) {
    const requestLog: Request[] = []
    const actual = await replayFixture(fixture as WireInput, requestLog)
    assert.deepEqual(requestLog, fixture.requests, `${fixture.id}: ordered wire requests`)
    assert.equal(requestLog.length, fixture.replies.length, `${fixture.id}: unused replies`)
    assert.deepEqual(actual, fixture.outcome, `${fixture.id}: client outcome`)
  }

  // This wire evidence is intentionally not a positive parity case: the pinned
  // action followed the link with credentials, but the candidate must stop.
  for (const fixture of contract.intentionalDifferences) {
    assert.equal(fixture.candidate, 'refuse-cross-origin-pagination')
    assert.equal(fixture.requests.length, 2)
    const [first, linked] = fixture.requests
    assert.ok(first && linked)
    assert.ok(linked.url.startsWith('{{linkedOrigin}}/'))
    assert.deepEqual(
      linked.headers,
      { ...first.headers, host: '{{linkedHost}}' },
      `${fixture.id}: legacy replay forwarded all headers, including authorization`,
    )
    const requestLog: Request[] = []
    const actual = await replayFixture(fixture as WireInput, requestLog)
    assert.deepEqual(requestLog, [first], `${fixture.id}: no request to linked origin`)
    assert.deepEqual(
      actual,
      { error: { name: 'Error', message: 'Cross-origin pagination URL' } },
      `${fixture.id}: candidate refusal`,
    )
  }
}
