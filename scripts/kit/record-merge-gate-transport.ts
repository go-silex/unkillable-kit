// Manual only: node scripts/kit/record-merge-gate-transport.ts /path/to/dist/index.js
// Use Node 24 type stripping so the pinned bundle runs on the same runtime as its GitHub runner.
// Review stdout as the replacement for merge-gate-transport.fixture.json. Format it
// with the repo's Biome before committing. No download or repo writes.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type RequestListener, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

const action = 'actions/github-script@3a2844b7e9c422d3c10d287c895573f7108da1b3'
const bundleSha256 = 'a19dfa306ede723fc0f980dca2c5a81058a7acdf9dca945a1ca7acbd37376c5e'
const sources = {
  rest: ['dist/index.js:61060-61068', 'dist/index.js:61419-61552'],
  pagination: ['dist/index.js:64366-64452'],
  graphql: ['dist/index.js:61667-61684'],
  retriesAndNoThrottling: [
    'action.yml:26-31',
    'src/main.ts:27-71',
    'src/retry-options.ts:10-17',
    'dist/index.js:64780-64789',
    'dist/index.js:64915-64941',
  ],
}
const run = promisify(execFile)
const [bundle] = process.argv.slice(2)
assert.equal(process.argv.length, 3, 'pass the pinned dist/index.js as the only argument')
assert.ok(bundle, 'missing action bundle path')
assert.match(process.version, /^v24\./, 'the pinned action uses Node 24')
const source = await readFile(resolve(bundle))
assert.equal(createHash('sha256').update(source).digest('hex'), bundleSha256, action)

type Params = Record<string, unknown>
type Headers = Record<string, string>
type RestOperation = { kind: 'rest' | 'paginate'; endpoint: string; params: Params }
type Operation = RestOperation | { kind: 'graphql'; query: string; variables: Params }
type Reply = { status: number; headers: Headers; body: string } | { close: true }
type Fixture = {
  id: string
  client: 'read' | 'writer'
  basePath: string
  operation: Operation
  replies: Reply[]
}
type Request = {
  method: string | undefined
  url: string
  headers: Headers
  body: string
}
type RestResponse = { status: number; url: string; headers: Headers; data: unknown }
type Endpoint = (params: Params) => Promise<RestResponse>
type ActionClient = {
  rest: Record<string, Record<string, Endpoint>>
  graphql: (query: string, variables: Params) => Promise<unknown>
  paginate: (endpoint: Endpoint, params: Params) => Promise<unknown>
}
type FetchCause = {
  name: string
  message: string
  cause?: { name: string; message: string; code?: string }
}
type ActionError = Error & {
  status?: number
  response?: RestResponse | { data?: unknown; errors?: unknown }
  headers?: Headers
  errors?: unknown
  data?: unknown
  cause?: FetchCause
}

const repo = { owner: 'acme', repo: 'widgets' }
const read: RestOperation = {
  kind: 'rest',
  endpoint: 'pulls.get',
  params: { ...repo, pull_number: 7 },
}
const merge: RestOperation = {
  kind: 'rest',
  endpoint: 'pulls.merge',
  params: { ...repo, pull_number: 7, sha: 'fixture-head', merge_method: 'squash' },
}
const list: RestOperation = {
  kind: 'paginate',
  endpoint: 'pulls.list',
  params: { ...repo, state: 'open', per_page: 100 },
}
const query: Operation = {
  kind: 'graphql',
  query: 'query($ids: [ID!]!) { nodes(ids: $ids) { id } }',
  variables: { ids: ['fixture-id'] },
}
const response = (status: number, headers: Headers = {}, body = '') => ({ status, headers, body })
const json = (status: number, body: unknown, headers: Headers = {}) =>
  response(status, { 'content-type': 'application/json', ...headers }, JSON.stringify(body))
const failure = (status: number) =>
  json(
    status,
    { message: `fixture HTTP ${status}` },
    {
      'x-github-request-id': `fixture-${status}`,
      ...(status === 429 || status === 503 ? { 'retry-after': '1' } : {}),
    },
  )
const next = (url: string) => ({ link: `<${url}>; rel="next", <{{origin}}/ignored>; rel="last"` })
const second = next('{{origin}}/repos/acme/widgets/pulls?state=open&per_page=100&page=2')
const fullCursor = '/different/path?cursor=opaque%2Bnext&per_page=2'
const test = (
  id: string,
  operation: Operation,
  replies: Reply[],
  client: Fixture['client'] = 'read',
  basePath = '',
): Fixture => ({
  id,
  client,
  basePath,
  operation,
  replies,
})
const raw: RestOperation = {
  kind: 'rest',
  endpoint: 'repos.getContent',
  params: {
    ...repo,
    path: '.github/workflows/quality ci.yml',
    ref: 'refs/heads/main+test',
    mediaType: { format: 'raw' },
  },
}
const sha: RestOperation = {
  kind: 'rest',
  endpoint: 'repos.getCommit',
  params: { ...repo, ref: 'release/v1 + test', mediaType: { format: 'sha' } },
}
const cases = [
  test('raw-content', raw, [response(200, { 'content-type': 'text/plain' }, '{"workflows":[]}')]),
  test('sha-object', sha, [json(200, { sha: 'fixture-head' })]),
  test('sha-text', sha, [response(200, { 'content-type': 'text/plain' }, 'fixture-head')]),
  test('malformed-json', raw, [response(200, { 'content-type': 'application/json' }, 'not JSON')]),
  test('full-link-url', list, [
    json(200, [{ number: 7 }], next(`{{origin}}${fullCursor}`)),
    json(200, [{ number: 8 }]),
  ]),
  test('page-two-404', list, [json(200, [{ number: 7 }], second), failure(404)]),
  test('page-two-409', list, [json(200, [{ number: 7 }], second), failure(409)]),
  test('page-two-503', list, [json(200, [{ number: 7 }], second), failure(503)]),
  ...(
    [
      [
        'workflow_runs',
        'actions.listWorkflowRunsForRepo',
        { head_sha: 'fixture-head', per_page: 100 },
      ],
      [
        'jobs',
        'actions.listJobsForWorkflowRunAttempt',
        { run_id: 123, attempt_number: 2, per_page: 100 },
      ],
      ['check_runs', 'checks.listForRef', { ref: 'fixture-head', per_page: 100 }],
    ] as const
  ).map(([key, endpoint, params]) =>
    test(`wrapped-${key}`, { kind: 'paginate', endpoint, params: { ...repo, ...params } }, [
      json(200, { total_count: 1, [key]: [{ id: 10 }] }),
    ]),
  ),
  test('paginated-empty-200', list, [response(200, { 'content-type': 'application/json' })]),
  test('paginated-empty-204', list, [response(204)]),
  test('direct-204', read, [response(204)]),
  test('direct-205', read, [response(205)]),
  test('not-modified', read, [response(304, { 'content-type': 'application/json' })]),
  test('redirect', read, [
    response(302, { location: '{{origin}}/redirected/pull?track=kept' }),
    json(200, { number: 7 }),
  ]),
  test('merge-success', merge, [json(200, { merged: true })], 'writer'),
  ...([403, 429, 503, 'network'] as const).flatMap((fault) => [
    test(`read-${fault}`, read, [fault === 'network' ? { close: true } : failure(fault)]),
    test(
      `writer-${fault}`,
      merge,
      [fault === 'network' ? { close: true } : failure(fault)],
      'writer',
    ),
  ]),
  test('direct-404', read, [failure(404)]),
  test('direct-409', read, [failure(409)]),
  test('direct-writer-422', merge, [failure(422)], 'writer'),
  test('ghes-rest', read, [json(200, { number: 7 })], 'read', '/api/v3'),
  test('graphql', query, [json(200, { data: { nodes: [null] } })]),
  test(
    'ghes-graphql-partial',
    query,
    [
      json(
        200,
        {
          data: { nodes: [null] },
          errors: [{ message: 'fixture partial error', path: ['nodes', 0] }],
        },
        { 'x-github-request-id': 'fixture-graphql' },
      ),
    ],
    'read',
    '/api/v3',
  ),
]
const intentionalDifferences = [
  {
    ...test('cross-origin-pagination', list, [
      json(200, [{ number: 7 }], next(`{{linkedOrigin}}${fullCursor}`)),
      json(200, [{ number: 8 }]),
    ]),
    candidate: 'refuse-cross-origin-pagination',
  },
]

// Keep every wire header; only ephemeral authorities and the UA runtime suffix vary.
function normalizedRequestHeaders(
  values: Record<string, string[] | undefined>,
  hosts: Map<string, string>,
) {
  return Object.fromEntries(
    Object.entries(values)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entries]) => {
        assert.ok(entries?.length === 1, `unexpected repeated or missing header: ${key}`)
        const [value] = entries
        if (key === 'host') return [key, hosts.get(value) ?? value]
        if (key === 'user-agent')
          return [key, value.replace(/ Node\.js\/\d+(?:\.\d+)*(?: \([^)]*\))?$/, '')]
        return [key, value]
      }),
  )
}

// The child runs the unmodified bundle and serializes its public result/error. Keep
// protocol headers and the fetch cause, excluding incidental server and runner fields.
const script = async (
  github: ActionClient,
  getOctokit: (token: string) => ActionClient,
  scenario: Fixture,
) => {
  const headers = (values: Headers) =>
    Object.fromEntries(
      Object.entries(values).filter(([key]) =>
        ['content-type', 'link', 'location', 'retry-after', 'x-github-request-id'].includes(key),
      ),
    )
  const result = ({ status, url, headers: values, data }: RestResponse) => ({
    status,
    url,
    headers: headers(values),
    data,
  })
  const client = scenario.client === 'writer' ? getOctokit('fixture-writer') : github
  const op = scenario.operation
  try {
    if (op.kind === 'graphql') return { value: await client.graphql(op.query, op.variables) }
    const [resource, name] = op.endpoint.split('.')
    const endpoint = client.rest[resource]?.[name]
    if (!endpoint) throw new Error(`Unknown fixture endpoint: ${op.endpoint}`)
    if (op.kind === 'paginate') return { value: await client.paginate(endpoint, op.params) }
    return { value: result(await endpoint(op.params)) }
  } catch (caught) {
    const error = caught as ActionError
    return {
      error: {
        name: error.name,
        message: error.message,
        status: error.status,
        response:
          error.response && ('status' in error.response ? result(error.response) : error.response),
        headers: error.headers && headers(error.headers),
        errors: error.errors,
        data: error.data,
        cause: error.cause && {
          name: error.cause.name,
          message: error.cause.message,
          cause: error.cause.cause && {
            name: error.cause.cause.name,
            message: error.cause.cause.message,
            code: error.cause.cause.code,
          },
        },
      },
    }
  }
}

async function listen(server: Server) {
  const { promise, resolve, reject } = Promise.withResolvers<string>()
  server.once('error', reject)
  server.once('listening', () => {
    const address = server.address()
    if (!address || typeof address === 'string') {
      reject(new Error('fixture server has no TCP address'))
      return
    }
    resolve(`http://127.0.0.1:${address.port}`)
  })
  server.listen(0, '127.0.0.1')
  return promise
}

const scratch = await mkdtemp(join(tmpdir(), 'record-merge-gate-transport-'))
try {
  // Hash and execute the same bytes, not a mutable user-supplied path.
  const actionPath = join(scratch, 'action.cjs')
  const outputPath = join(scratch, 'output')
  await writeFile(actionPath, source)
  const recorded: Array<Fixture & { requests: Request[]; outcome: unknown }> = []
  for (const scenario of [...cases, ...intentionalDifferences]) {
    const requests: Request[] = []
    let origin = ''
    let linkedOrigin = ''
    const hosts = new Map<string, string>()
    const template = (value: string) =>
      value.replaceAll(origin, '{{origin}}').replaceAll(linkedOrigin, '{{linkedOrigin}}')
    const expand = (value: string) =>
      value.replaceAll('{{origin}}', origin).replaceAll('{{linkedOrigin}}', linkedOrigin)
    const listener =
      (authority: string): RequestListener =>
      async (req, res) => {
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(chunk)
        const reply = scenario.replies[requests.length] ?? scenario.replies.at(-1)
        assert.ok(reply, `missing loopback reply for ${scenario.id}`)
        requests.push({
          method: req.method,
          url: authority + req.url,
          headers: normalizedRequestHeaders(req.headersDistinct, hosts),
          body: Buffer.concat(chunks).toString(),
        })
        if ('close' in reply) req.socket.destroy()
        else
          res
            .writeHead(
              reply.status,
              Object.fromEntries(
                Object.entries(reply.headers).map(([key, value]) => [key, expand(value)]),
              ),
            )
            .end(expand(reply.body))
      }
    const primary = createServer(listener('{{origin}}'))
    const linked = createServer(listener('{{linkedOrigin}}'))
    try {
      const [primaryUrl, linkedUrl] = await Promise.all([listen(primary), listen(linked)])
      origin = primaryUrl
      linkedOrigin = linkedUrl
      hosts.set(new URL(origin).host, '{{host}}')
      hosts.set(new URL(linkedOrigin).host, '{{linkedHost}}')
      await writeFile(outputPath, '')
      await run(process.execPath, [actionPath], {
        timeout: 10000,
        env: {
          GITHUB_API_URL: origin + scenario.basePath,
          GITHUB_OUTPUT: outputPath,
          INPUT_DEBUG: 'false',
          INPUT_RETRIES: '0',
          'INPUT_GITHUB-TOKEN': 'fixture-reader',
          INPUT_SCRIPT: `return (${script})(github, getOctokit, ${JSON.stringify(scenario)})`,
        },
      })
      const output = await readFile(outputPath, 'utf8')
      const match = /^result<<([^\n]+)\n([^\n]+)\n\1\n$/.exec(output)
      assert.ok(match, `missing result for ${scenario.id}`)
      const outcome: unknown = JSON.parse(template(match[2]))
      recorded.push({ ...scenario, requests, outcome })
    } finally {
      for (const server of [primary, linked]) {
        server.close()
        server.closeAllConnections()
      }
    }
  }
  const output = {
    action,
    bundleSha256,
    node: process.version,
    sources,
    cases: recorded.slice(0, cases.length),
    intentionalDifferences: recorded.slice(cases.length),
  }
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`)
} finally {
  await rm(scratch, { recursive: true, force: true })
}
