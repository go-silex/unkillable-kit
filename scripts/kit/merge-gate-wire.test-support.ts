import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { createGateMerger, createGateReader } from './lib/merge-gate-github'
import { outputsFrom } from './merge-gate-guard.test-support'
import { literalGateCommand, temporaryDirectory } from './merge-gate-test-harness'
import wire from './merge-gate-transport.fixture.json'

type Request = {
  method: string
  url: string
  headers: Record<string, string | string[] | undefined>
  body: string
}
type Reply = { status: number; headers?: Record<string, string>; body?: string } | { close: true }

export async function wireServer(reply: (request: Request) => Reply) {
  let error: unknown
  const requests: Request[] = []
  const server = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk)
      const entry = {
        method: request.method ?? '',
        url: `http://${request.headers.host}${request.url}`,
        headers: request.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }
      requests.push(entry)
      const next = reply(entry)
      if ('close' in next) request.socket.destroy()
      else response.writeHead(next.status, next.headers).end(next.body)
    } catch (cause) {
      error ??= cause
      response.writeHead(500).end()
    }
  })
  const { promise, resolve, reject } = Promise.withResolvers<void>()
  server.once('error', reject)
  server.listen(0, '127.0.0.1', resolve)
  await promise
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return {
    origin: `http://127.0.0.1:${address.port}`,
    requests,
    assertHealthy() {
      if (error) throw error
    },
    dispose() {
      server.close()
      server.closeAllConnections()
    },
  }
}

type WireCase = {
  id: string
  basePath: string
  client: string
  operation:
    | { kind: 'graphql'; query: string; variables: { ids: string[] } }
    | { kind: 'rest' | 'paginate'; endpoint: string; params: Record<string, unknown> }
  replies: Reply[]
  requests: Array<{ method: string; url: string; headers: Record<string, string>; body: string }>
  outcome: {
    error?: { name: string; message: string; status?: number; cause?: unknown }
    value?: unknown
  }
}

async function replayWireCase(fixture: WireCase) {
  let consumed = 0
  const next = () => {
    const reply = fixture.replies[consumed++]
    assert.ok(reply, 'unexpected additional HTTP attempt')
    if ('close' in reply) return reply
    return {
      ...reply,
      headers: Object.fromEntries(
        Object.entries(reply.headers ?? {}).map(([key, value]) => [key, expand(value)]),
      ),
    }
  }
  const primary = await wireServer(next)
  // Keep the recorded opaque URL path/query, but the Bun adapter never follows a
  // Link to a different origin with repository credentials.
  function expand(text: string) {
    return text
      .replaceAll('{{origin}}', primary.origin)
      .replaceAll('{{linkedOrigin}}', primary.origin)
  }
  try {
    const options = { baseUrl: primary.origin + fixture.basePath, orchestrationId: 'fixture-id' }
    const reader = createGateReader('fixture-reader', options)
    const merger = createGateMerger('fixture-writer', options)
    const operation = fixture.operation
    const result = async () => {
      if (operation.kind === 'graphql') return reader.graphql(operation.query, operation.variables)
      const routes = fixture.client === 'read' ? reader.rest : merger.rest
      const [namespace, method] = operation.endpoint.split('.')
      // The captured endpoint names and arguments are tested as data, not rewritten for this adapter.
      const endpoint = (
        routes as unknown as Record<
          string,
          Record<
            string,
            (
              params: Record<string, unknown>,
            ) => Promise<{ data: unknown; headers: Record<string, string> }>
          >
        >
      )[namespace][method]
      assert.equal(typeof endpoint, 'function')
      if (operation.kind === 'paginate') {
        type Paginate = (
          route: typeof endpoint,
          params: Record<string, unknown>,
        ) => Promise<unknown>
        return (reader.paginate as unknown as Paginate)(endpoint, operation.params)
      }
      return endpoint(operation.params)
    }
    if (fixture.outcome.error) {
      const { cause, message, name, status } = fixture.outcome.error
      // Socket diagnostics are runtime-specific; Octokit's numeric status and attempt count are not.
      await assert.rejects(result, (error: Error & { status?: number }) => {
        if (status !== undefined) assert.equal(error.status, status)
        if (!cause) assert.equal(error.message, message)
        assert.equal(error.name, name)
        return true
      })
    } else if (operation.kind === 'rest') {
      const value = (await result()) as {
        status: number
        url: string
        data: unknown
        headers: Record<string, string>
      }
      const expected = fixture.outcome.value as typeof value
      assert.equal(value.status, expected.status)
      assert.equal(value.url, expand(expected.url))
      assert.deepEqual(value.data, expected.data)
      for (const [key, entry] of Object.entries(expected.headers))
        assert.equal(value.headers[key], expand(entry))
    } else {
      assert.deepEqual(await result(), fixture.outcome.value)
    }
    primary.assertHealthy()
    const requests = primary.requests
    assert.equal(requests.length, fixture.requests.length, 'HTTP attempt count')
    for (const [index, expected] of fixture.requests.entries()) {
      const actual = requests[index]
      assert.equal(actual.method, expected.method)
      assert.equal(actual.url, expand(expected.url))
      assert.equal(actual.body, expand(expected.body))
      for (const [key, entry] of Object.entries(expected.headers))
        assert.equal(actual.headers[key], expand(entry), key)
      assert.match(String(actual.headers['user-agent']), /^actions\/github-script(?:\s|$)/)
      assert.equal(actual.headers['x-github-api-version'], undefined)
      assert.equal(actual.headers['x-github-next-global-id'], undefined)
    }
  } finally {
    primary.dispose()
  }
}

export async function checkWireReplay() {
  for (const fixture of wire.cases as WireCase[]) {
    try {
      await replayWireCase(fixture)
    } catch (error) {
      throw new Error(`pinned wire case ${fixture.id}`, { cause: error })
    }
  }
}

export async function checkCrossOriginPagination() {
  const linked = await wireServer(() => ({ status: 500 }))
  const primary = await wireServer(() => ({
    status: 200,
    headers: { 'content-type': 'application/json', link: `<${linked.origin}/other>; rel="next"` },
    body: '[]',
  }))
  try {
    const reader = createGateReader('fixture-reader', { baseUrl: primary.origin })
    await assert.rejects(
      reader.paginate(reader.rest.pulls.list, {
        owner: 'acme',
        repo: 'widgets',
        state: 'open',
        per_page: 100,
      }),
    )
    assert.equal(primary.requests.length, 1)
    assert.deepEqual(linked.requests, [], 'cross-origin Link must not receive the read credential')
    primary.assertHealthy()
  } finally {
    primary.dispose()
    linked.dispose()
  }
}

export async function runLiteralWorkflow(
  root: string,
  source: string,
  eventName: string,
  payload: Record<string, unknown>,
  env: Record<string, string>,
) {
  const literal = literalGateCommand(source)
  assert.ok(literal, 'expected literal Bun command in shipped YAML')
  const directory = temporaryDirectory('kit-gate-process-')
  try {
    const event = join(directory.path, 'event.json')
    const output = join(directory.path, 'output')
    writeFileSync(event, JSON.stringify(payload))
    writeFileSync(output, '')
    const child = Bun.spawn([process.execPath, ...literal.argv], {
      cwd: root,
      env: {
        GITHUB_ACTIONS: 'true',
        GITHUB_EVENT_PATH: event,
        GITHUB_EVENT_NAME: eventName,
        GITHUB_REPOSITORY: 'kit/fixture',
        GITHUB_RUN_ID: '99',
        GITHUB_SHA: '1'.repeat(40),
        GITHUB_REF: 'refs/heads/main',
        GITHUB_OUTPUT: output,
        ...env,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    return { exitCode, stdout, stderr, outputs: outputsFrom(output) }
  } finally {
    directory.dispose()
  }
}
