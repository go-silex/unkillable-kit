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
