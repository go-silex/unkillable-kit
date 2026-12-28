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

function unwrap<R>(data: ListBody<R>) {
  if (Array.isArray(data)) return data
  if ('workflow_runs' in data) return data.workflow_runs
  if ('jobs' in data) return data.jobs
  return data.check_runs
}

export async function paginatePages<P, R>(
  endpoint: (params: P & { page: number }) => Promise<{
    data: ListBody<R>
    headers?: { link?: string }
  }>,
  params: P,
): Promise<R[]> {
  const items: R[] = []
  let page = 1
  while (true) {
    try {
      const { data, headers } = await endpoint({ ...params, page })
      items.push(...unwrap(data))
      const url = headers?.link?.match(/<([^<>]+)>;\s*rel="next"/)?.[1]
      if (!url) return items
      const next = new URL(url).searchParams.get('page')
      assert.ok(next, 'fixture Link must identify the next page')
      page = Number(next)
    } catch (error) {
      if (error instanceof Error && 'status' in error && error.status === 409) return items
      throw error
    }
  }
}

export function graphqlData<T>(envelope: { data: T; errors?: { message: string }[] }) {
  const { data, errors } = envelope
  if (errors) {
    const error = new Error(
      `Request failed due to following response errors:\n${errors.map(({ message }) => ` - ${message}`).join('\n')}`,
    )
    throw Object.assign(error, {
      name: 'GraphqlResponseError',
      response: envelope,
      errors,
      data,
    })
  }
  return data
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
