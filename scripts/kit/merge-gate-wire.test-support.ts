import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { createGateMerger, createGateReader, proxyFor } from './lib/merge-gate-github'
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
      const target = request.url ?? ''
      const entry = {
        method: request.method ?? '',
        url: target.startsWith('http://') ? target : `http://${request.headers.host}${target}`,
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

type WireResponse = { status: number; url: string; headers: Record<string, string>; data: unknown }
type WireError = Error & {
  status?: number
  response?: unknown
  headers?: Record<string, string>
  data?: unknown
  errors?: unknown
}

type WireCase = {
  id: string
  basePath: string
  client: string
  candidate?: 'refuse-cross-origin-pagination'
  operation:
    | { kind: 'graphql'; query: string; variables: { ids: string[] } }
    | { kind: 'rest' | 'paginate'; endpoint: string; params: Record<string, unknown> }
  replies: Reply[]
  requests: Array<{ method: string; url: string; headers: Record<string, string>; body: string }>
  outcome: {
    error?: Omit<WireError, 'stack' | 'cause'> & {
      cause?: {
        name: string
        message: string
        cause: { name: string; message: string; code: string }
      }
    }
    value?: unknown
  }
}

// The recorder excludes these loopback server defaults, not the GitHub headers.
const serverHeaders: Record<string, true> = {
  connection: true,
  'content-length': true,
  date: true,
  'keep-alive': true,
  'transfer-encoding': true,
}

async function replayWireCase(fixture: WireCase, orchestrationId?: string) {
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
  const host = new URL(primary.origin).host
  let linked: typeof primary | undefined
  let linkedHost: string | undefined
  function expand(text: string) {
    return text
      .replaceAll('{{origin}}', primary.origin)
      .replaceAll('{{host}}', host)
      .replaceAll('{{linkedOrigin}}', linked?.origin ?? '{{linkedOrigin}}')
      .replaceAll('{{linkedHost}}', linkedHost ?? '{{linkedHost}}')
  }

  function checkHeaders(actual: Record<string, string>, expected: Record<string, string>) {
    assert.deepEqual(
      Object.fromEntries(
        Object.entries(actual).filter(([key]) => !Object.hasOwn(serverHeaders, key)),
      ),
      Object.fromEntries(Object.entries(expected).map(([key, value]) => [key, expand(value)])),
    )
  }

  function checkResponse(actual: WireResponse, expected: WireResponse) {
    assert.ok(actual, 'expected a GitHub response')
    assert.equal(actual.status, expected.status)
    assert.equal(actual.url, expand(expected.url))
    assert.deepEqual(actual.data, expected.data)
    checkHeaders(actual.headers, expected.headers)
  }

  try {
    if (fixture.candidate) {
      linked = await wireServer(next)
      linkedHost = new URL(linked.origin).host
    }
    const options = { baseUrl: primary.origin + fixture.basePath, orchestrationId }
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
    if (fixture.candidate) {
      assert.equal(fixture.candidate, 'refuse-cross-origin-pagination')
      assert.equal(fixture.requests.length, 2)
      assert.match(fixture.requests[1].url, /^\{\{linkedOrigin\}\}\//)
      await assert.rejects(result, { message: 'Untrusted GitHub API URL' })
      assert.equal(linked?.requests.length, 0, 'cross-origin Link must not receive the credential')
    } else if (fixture.outcome.error) {
      const expected = fixture.outcome.error
      await assert.rejects(result, (error: WireError) => {
        assert.equal(error.name, expected.name)
        assert.equal(error.status, expected.status)
        assert.equal(Object.prototype.propertyIsEnumerable.call(error, 'response'), false)
        if (expected.cause) {
          // Node records a nested Undici socket error; Bun supplies its native reset diagnostic.
          assert.deepEqual(expected.cause, {
            name: 'TypeError',
            message: 'fetch failed',
            cause: { name: 'SocketError', message: 'other side closed', code: 'UND_ERR_SOCKET' },
          })
          assert.equal(expected.message, 'other side closed')
          assert.match(
            error.message,
            /^ECONNRESET: The socket connection was closed unexpectedly\b/,
          )
          assert.equal(error.response, undefined)
          assert.equal(error.cause, undefined)
        } else {
          assert.equal(error.message, expected.message)
          if (expected.headers) {
            assert.ok(error.headers, 'expected GraphQL response headers')
            assert.equal(Object.prototype.propertyIsEnumerable.call(error, 'headers'), false)
            checkHeaders(error.headers, expected.headers)
            assert.deepEqual(error.response, expected.response)
            assert.deepEqual(error.data, expected.data)
            assert.deepEqual(error.errors, expected.errors)
          } else {
            checkResponse(error.response as WireResponse, expected.response as WireResponse)
          }
        }
        return true
      })
    } else if (operation.kind === 'rest') {
      checkResponse((await result()) as WireResponse, fixture.outcome.value as WireResponse)
    } else {
      assert.deepEqual(await result(), fixture.outcome.value)
    }
    primary.assertHealthy()
    const requests = primary.requests
    const expectedRequests = fixture.candidate ? fixture.requests.slice(0, 1) : fixture.requests
    assert.equal(requests.length, expectedRequests.length, 'HTTP attempt count')
    for (const [index, expected] of expectedRequests.entries()) {
      const actual = requests[index]
      assert.equal(actual.method, expected.method)
      assert.equal(actual.url, expand(expected.url))
      assert.equal(actual.body, expand(expected.body))
      const { authorization, ...actualHeaders } = actual.headers
      const { authorization: expectedAuth, ...expectedHeaders } = expected.headers
      assert.ok(authorization === expectedAuth, 'unexpected authorization header')
      assert.equal(expectedHeaders['accept-language'], '*')
      assert.equal(expectedHeaders['sec-fetch-mode'], 'cors')
      assert.equal(expectedHeaders['accept-encoding'], 'gzip, deflate')
      // These three headers are native-client defaults, not set by the gate.
      delete expectedHeaders['accept-language']
      delete expectedHeaders['sec-fetch-mode']
      expectedHeaders['accept-encoding'] = 'gzip, deflate, br, zstd'
      const userAgent = expectedHeaders['user-agent'].replace(/ octokit-core\.js\/\S+$/, '')
      assert.equal(userAgent, 'actions/github-script')
      expectedHeaders['user-agent'] = orchestrationId
        ? `${userAgent} actions_orchestration_id/fixture_id_-`
        : userAgent
      assert.deepEqual(
        actualHeaders,
        Object.fromEntries(
          Object.entries(expectedHeaders).map(([key, value]) => [key, expand(value)]),
        ),
      )
    }
  } finally {
    primary.dispose()
    linked?.dispose()
  }
}

export async function checkWireReplay() {
  for (const fixture of [...wire.cases, ...wire.intentionalDifferences] as WireCase[]) {
    try {
      await replayWireCase(fixture, fixture.id === 'raw-content' ? '  fixture/id!-  ' : undefined)
    } catch (error) {
      throw new Error(`pinned wire case ${fixture.id}`, { cause: error })
    }
  }
}

export async function checkPinnedProxy() {
  const loopbackProxy = await wireServer(() => ({
    status: 200,
    headers: { 'content-type': 'application/json' },
    body: '{"number":7}',
  }))
  try {
    const proxy = `${loopbackProxy.origin}/`
    for (const [base, noProxy, bypass] of [
      ['http://example.invalid', '.example.invalid', false],
      ['http://api.example.invalid', '.EXAMPLE.invalid', true],
      ['http://example.invalid', 'example.invalid', true],
      ['http://api.example.invalid', 'example.invalid', true],
      ['http://notexample.invalid', 'example.invalid', false],
      ['http://example.invalid:80', 'example.invalid:80', true],
      ['https://example.invalid', ' , example.invalid:443, ', true],
      ['https://api.example.invalid:8443', '.example.invalid:8443', true],
      ['https://example.invalid:8443', '.example.invalid:8443', false],
      ['https://api.example.invalid:8444', '.example.invalid:8443', false],
      ['http://example.invalid:8123', '*', true],
      ['http://192.0.2.1:8123', '192.0.2.1:8123', true],
      ['http://192.0.2.1:8124', '192.0.2.1:8123', false],
      ['http://[2001:db8::1]', '[2001:DB8::1]:80', true],
      ['http://[2001:db8::2]', '[2001:db8::1]', false],
      ['http://127.0.0.2', '', true],
      ['http://localhost:8123', '', true],
      ['http://[0:0:0:0:0:0:0:1]', '', true],
    ] as const) {
      assert.equal(
        proxyFor(new URL(base), { HTTP_PROXY: proxy, HTTPS_PROXY: proxy, NO_PROXY: noProxy }),
        bypass ? false : proxy,
        `${base} with NO_PROXY=${noProxy}`,
      )
    }
    const api = new URL('http://example.invalid')
    assert.equal(proxyFor(api, { http_proxy: proxy, HTTP_PROXY: 'http://other.invalid' }), proxy)
    assert.equal(
      proxyFor(new URL('https://example.invalid'), {
        https_proxy: proxy,
        HTTPS_PROXY: 'http://other.invalid',
      }),
      proxy,
    )
    assert.equal(
      proxyFor(api, { NO_PROXY: '*', no_proxy: '.example.invalid', HTTP_PROXY: proxy }),
      proxy,
    )
    assert.equal(proxyFor(api, { NO_PROXY: '*', no_proxy: '', HTTP_PROXY: proxy }), false)
    assert.equal(
      proxyFor(api, { NO_PROXY: '.example.invalid', no_proxy: '*', HTTP_PROXY: proxy }),
      false,
    )
    assert.equal(proxyFor(api, { ALL_PROXY: proxy }), false)

    // Bun's default matcher treats the apex as a match for this leading-dot suffix.
    // A child gets that policy without changing the harness environment or inheriting its credentials.
    const module = new URL('./lib/merge-gate-github.ts', import.meta.url).href
    const child = Bun.spawn(
      [
        process.execPath,
        '--no-env-file',
        '-e',
        `import { createGateReader } from ${JSON.stringify(module)};
        const {data} = await createGateReader('fixture-reader', { baseUrl: 'http://example.invalid' })
          .rest.pulls.get({ owner: 'acme', repo: 'widgets', pull_number: 7 });
        if (data.number !== 7 || process.env.NO_PROXY !== '.example.invalid') process.exit(2);`,
      ],
      {
        env: { HTTP_PROXY: proxy, NO_PROXY: '.example.invalid' },
        stdout: 'ignore',
        stderr: 'ignore',
        timeout: 3000,
      },
    )
    assert.equal(await child.exited, 0, 'pinned proxy override should reach the loopback proxy')
    assert.equal(loopbackProxy.requests.length, 1)
    const [request] = loopbackProxy.requests
    assert.equal(request.method, 'GET')
    assert.equal(request.url, 'http://example.invalid/repos/acme/widgets/pulls/7')
    assert.ok(request.headers.authorization === 'token fixture-reader', 'wrong proxied credential')
    loopbackProxy.assertHealthy()
  } finally {
    loopbackProxy.dispose()
  }
}

export async function runLiteralWorkflow(
  root: string,
  source: string,
  eventName: string,
  payload: Record<string, unknown>,
  env: Record<string, string>,
  outputPath?: string,
) {
  const literal = literalGateCommand(source)
  assert.ok(literal, 'expected literal Bun command in shipped YAML')
  const directory = temporaryDirectory('kit-gate-process-')
  try {
    const event = join(directory.path, 'event.json')
    const output = outputPath ?? join(directory.path, 'output')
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
        ...(outputPath === undefined ? {} : { GITHUB_OUTPUT: output }),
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
