import assert from 'node:assert/strict'
import contract from './merge-gate-transport.fixture.json'

type ListBody<R> =
  | R[]
  | { total_count: number; workflow_runs: R[] }
  | { total_count: number; jobs: R[] }
  | { total_count: number; check_runs: R[] }

function unwrap<R>(data: ListBody<R>) {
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
  const items: R[] = []
  let page = firstPage(params)
  while (true) {
    try {
      const { data, headers } = await endpoint({ ...params, page })
      items.push(...unwrap(data))
      const link = headers?.link?.match(/<([^<>]+)>;\s*rel="next"/)?.[1]
      if (!link) return items
      const next = new URL(link).searchParams.get('page')
      assert.ok(next, 'fixture Link must identify the next page')
      page = Number(next)
    } catch (error) {
      if (
        error instanceof Error &&
        'status' in error &&
        error.status === contract.pagination.terminalStatus
      )
        return items
      throw error
    }
  }
}

export function graphqlData<T>({ data, errors }: { data: T; errors?: { message: string }[] }) {
  if (errors) {
    const error = new Error(
      `Request failed due to following response errors:\n${errors.map(({ message }) => ` - ${message}`).join('\n')}`,
    )
    error.name = 'GraphqlResponseError'
    throw error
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
  assert.equal(
    mediaType?.format,
    format,
    `this endpoint requires Accept: ${contract.rest.accept[format]}`,
  )
}

export async function checkTransportFixtures() {
  for (const fixture of contract.pagination.cases) {
    const pages: number[] = []
    const result = paginatePages(async ({ page }) => {
      pages.push(page)
      const response = fixture.pages.find((entry) => entry.page === page)
      assert.ok(response, `unexpected page ${page}`)
      if ('status' in response)
        throw Object.assign(new Error('fixture REST failure'), { status: response.status })
      assert.ok(response.data)
      const link =
        'next' in response ? `<https://api.github.com/items?page=${response.next}>; rel="next"` : ''
      return { data: response.data, headers: { link } }
    }, {})
    if (fixture.error) await assert.rejects(result, { status: fixture.error })
    else assert.deepEqual(await result, fixture.result)
    assert.deepEqual(
      pages,
      fixture.pages.map(({ page }) => page),
    )
  }
  for (const fixture of contract.graphql.cases) {
    if (fixture.error)
      assert.throws(() => graphqlData(fixture.envelope), {
        name: 'GraphqlResponseError',
        message: /fixture partial error/,
      })
    else assert.deepEqual(graphqlData(fixture.envelope), fixture.result)
  }
  for (const fixture of contract.rest.cases) {
    assert.deepEqual(responseData(fixture.contentType, fixture.body), fixture.result)
  }
}
