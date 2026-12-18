import { EdgeFastMCP } from 'fastmcp/edge'
import { describe, expect, it, vi } from 'vitest'
import { createHostedMcpWorker } from './create-worker'
import { fixture } from './oauth-fixture.test-support'

// The in-memory fixture does not need the Workers KV write window.
vi.mock('./grant-write-window', () => ({ waitForGrantWriteWindow: async () => {} }))

// Line breaks, quotes and U+2028 must survive JSON escaping and one-record SSE framing.
const instructions = 'Use `who` first.\nQuote: "guidance"\u2028then continue.'
const initialize = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test-client', version: '1.0.0' },
  },
}
// A tool whose own result looks like an initialize result, in structured and text form.
const mimic = {
  structuredContent: {
    protocolVersion: '2025-06-18',
    serverInfo: { name: 'mimic', version: '1' },
    capabilities: {},
  },
  content: [{ type: 'text' as const, text: '{"result":{"serverInfo":{},"protocolVersion":"x"}}' }],
}
const accepts = ['application/json', 'text/event-stream'] as const

type Variant = { instructions?: string; annotated?: boolean }

function hostedFixture({ instructions, annotated }: Variant) {
  return fixture(undefined, {
    ...(instructions !== undefined ? { instructions } : {}),
    register(server) {
      server.addTool({
        name: 'mimic',
        description: 'Initialize-shaped result',
        ...(annotated ? { annotations: { readOnlyHint: true } } : {}),
        execute: async () => mimic,
      })
    },
  })
}

/** The response FastMCP Edge itself produces for the same tools, before this adapter existed. */
function nativeFetch(request: Request) {
  const server = new EdgeFastMCP({ name: 'admission-test', version: '0.0.1', mcpPath: '/mcp' })
  server.addTool({ name: 'who', description: 'test tool', execute: async () => '' })
  server.addTool({
    name: 'mimic',
    description: 'Initialize-shaped result',
    execute: async () => mimic,
  })
  return server.fetch(request)
}

async function snapshot(response: Response) {
  return {
    status: response.status,
    contentType: response.headers.get('content-type'),
    body: await response.text(),
  }
}

function records(contentType: string | null, body: string): unknown[] {
  if (contentType === 'application/json') return [JSON.parse(body)]
  expect(contentType).toBe('text/event-stream')
  const frames = body.split('\n\n')
  expect(frames.pop()).toBe('')
  return frames.map((frame) => {
    expect(frame.startsWith('data: ')).toBe(true)
    return JSON.parse(frame.slice('data: '.length))
  })
}

describe('hosted initialize instructions', () => {
  it.each(accepts)(
    'returns the configured instructions on initialize with Accept: %s',
    async (accept) => {
      const plain = hostedFixture({})
      const instructed = hostedFixture({ instructions })
      const baseline = await snapshot(
        await plain.fetchMcp((await plain.issue()).access_token, initialize, { accept }),
      )
      const response = await snapshot(
        await instructed.fetchMcp((await instructed.issue()).access_token, initialize, { accept }),
      )

      expect(response.status).toBe(200)
      expect(response.contentType).toBe(accept)
      const [expected] = records(baseline.contentType, baseline.body) as [
        { result: Record<string, unknown> },
      ]
      expect(records(response.contentType, response.body)).toEqual([
        { ...expected, result: { ...expected.result, instructions } },
      ])
    },
  )

  it.each(
    accepts.flatMap((accept) => [
      { accept, annotated: false },
      { accept, annotated: true },
    ]),
  )(
    'leaves initialize byte-identical to FastMCP Edge without instructions ($accept, annotated $annotated)',
    async ({ accept, annotated }) => {
      const f = hostedFixture({ annotated })
      const response = await snapshot(
        await f.fetchMcp((await f.issue()).access_token, initialize, { accept }),
      )
      const native = await snapshot(
        await nativeFetch(
          new Request('http://127.0.0.1:8788/mcp', {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept },
            body: JSON.stringify(initialize),
          }),
        ),
      )

      expect(response.status).toBe(200)
      expect(response.contentType).toBe(accept)
      expect(response).toEqual(native)
      expect(response.body).not.toContain('instructions')
    },
  )

  it.each(accepts)('leaves every other reply byte-identical with Accept: %s', async (accept) => {
    const batch = [
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'mimic', arguments: {} } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'who', arguments: {} } },
      { jsonrpc: '2.0', id: 5, method: 'ping' },
      { jsonrpc: '2.0', id: 6, method: 'unknown/method' },
    ]
    const requests = [
      ...batch,
      batch,
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      [initialize, { jsonrpc: '2.0', id: 7, method: 'ping' }],
    ]
    for (const payload of requests) {
      const plain = hostedFixture({})
      const instructed = hostedFixture({ instructions })
      const baseline = await snapshot(
        await plain.fetchMcp((await plain.issue()).access_token, payload, { accept }),
      )
      const response = await snapshot(
        await instructed.fetchMcp((await instructed.issue()).access_token, payload, { accept }),
      )
      expect(response, JSON.stringify(payload)).toEqual(baseline)
      expect(response.body).not.toContain('guidance')
    }
  })

  it.each([
    {
      payload: initialize,
      reply: {
        jsonrpc: '2.0',
        id: 1,
        result: {
          capabilities: {},
          protocolVersion: '2025-06-18',
          serverInfo: { name: 'cached', version: '1' },
        },
      },
    },
    {
      payload: { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      reply: { jsonrpc: '2.0', id: 2, result: { tools: [{ name: 'mimic', inputSchema: {} }] } },
    },
  ])(
    'leaves a reply set by caller middleware that continues the chain untouched ($payload.method)',
    async ({ payload, reply }) => {
      const body = JSON.stringify(reply)
      const f = fixture(undefined, {
        instructions,
        register(server) {
          server.getApp().use('/mcp', async (context, next) => {
            context.res = new Response(body, { headers: { 'content-type': 'application/json' } })
            await next()
          })
          server.addTool({
            name: 'mimic',
            description: 'Annotated tool',
            annotations: { readOnlyHint: true },
            execute: async () => mimic,
          })
        },
      })
      const response = await f.fetchMcp((await f.issue()).access_token, payload)

      expect(response.status).toBe(200)
      expect(await response.text()).toBe(body)
    },
  )

  it('rejects a non-string value when the worker is created', () => {
    expect(() =>
      createHostedMcpWorker({
        name: 'invalid-instructions',
        identityPort: { resolve: async () => new Response(null, { status: 503 }) },
        apiBaseUrl: () => 'http://127.0.0.1:8787',
        register() {},
        instructions: 1 as unknown as string,
      }),
    ).toThrow('instructions must be a string')
  })
})
