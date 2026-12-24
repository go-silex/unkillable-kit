import { describe, expect, it, vi } from 'vitest'
import * as z from 'zod'
import { createToolCatalogue, toolRefusal } from '../index'
import { fixture } from './oauth-fixture.test-support'

// The in-memory fixture does not need the Workers KV write window.
vi.mock('./grant-write-window', () => ({ waitForGrantWriteWindow: async () => {} }))

const catalogue = createToolCatalogue([
  {
    name: 'catalogue_tool',
    description: 'Catalogue tool',
    input: z.object({ query: z.string() }),
    effect: 'read',
    auth: 'none',
    annotations: {
      title: 'Catalogue title',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    execute: async () => toolRefusal({ code: 'NOT_READY' }),
  },
  {
    name: 'replaced_tool',
    description: 'Original tool',
    input: z.object({}),
    annotations: { title: 'Original title', destructiveHint: true },
    execute: async () => 'original',
  },
])

const directDescription = 'Direct\u2028tool\u2029description'
const middlewareReply = {
  jsonrpc: '2.0',
  id: 1,
  result: { tools: [{ name: 'direct_tool', description: 'Middleware reply' }] },
}

function annotatedFixture(middleware?: 'pretty' | 'short-circuit') {
  return fixture(undefined, {
    register(server) {
      if (middleware === 'pretty') {
        // fastmcp's app is Hono 4: a built-in middleware of the Kit's Hono 5 does not type-check here.
        server.getApp().use('/mcp', async (context, next) => {
          await next()
          if (!context.res.headers.get('content-type')?.startsWith('application/json')) return
          const body = JSON.stringify(await context.res.json(), null, 2)
          context.res = new Response(body, context.res)
        })
      }
      if (middleware === 'short-circuit') {
        server.getApp().use('/mcp', async (context, _next) => context.json(middlewareReply))
      }
      catalogue.registerAll(server)
      server.addTool({
        name: 'direct_tool',
        description: directDescription,
        annotations: { title: 'Direct title', readOnlyHint: false, openWorldHint: true },
        execute: async () => 'direct',
      })
      server.addTool({
        name: 'replaced_tool',
        description: 'Replacement tool',
        execute: async () => 'replacement',
      })
    },
  })
}

const tools = [
  { name: 'who', description: 'test tool', inputSchema: { type: 'object' } },
  {
    name: 'catalogue_tool',
    description: 'Catalogue tool',
    inputSchema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Catalogue title',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'direct_tool',
    description: directDescription,
    inputSchema: { type: 'object' },
    annotations: { title: 'Direct title', readOnlyHint: false, openWorldHint: true },
  },
  { name: 'replaced_tool', description: 'Replacement tool', inputSchema: { type: 'object' } },
]

describe('hosted tool annotations', () => {
  it('advertises annotations for catalogue and direct tools without changing other list fields', async () => {
    const f = annotatedFixture()
    const { access_token: token } = await f.issue()
    const response = await f.fetchMcp(token, { jsonrpc: '2.0', id: 1, method: 'tools/list' })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ jsonrpc: '2.0', id: 1, result: { tools } })
  })

  it('lets caller middleware format the already annotated JSON', async () => {
    const f = annotatedFixture('pretty')
    const { access_token: token } = await f.issue()
    const response = await f.fetchMcp(token, { jsonrpc: '2.0', id: 1, method: 'tools/list' })

    expect(response.status).toBe(200)
    const text = await response.text()
    expect(text).toContain('\n  "result": {')
    expect(JSON.parse(text)).toEqual({ jsonrpc: '2.0', id: 1, result: { tools } })
  })

  it('leaves a response supplied by short-circuiting middleware untouched', async () => {
    const f = annotatedFixture('short-circuit')
    const { access_token: token } = await f.issue()
    const response = await f.fetchMcp(token, { jsonrpc: '2.0', id: 1, method: 'ping' })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual(middlewareReply)
  })

  it.each(['application/json', 'text/event-stream'])(
    'preserves a refusal and ping beside the annotated list with Accept: %s',
    async (accept) => {
      const f = annotatedFixture()
      const { access_token: token } = await f.issue()
      const response = await f.fetchMcp(
        token,
        [
          { jsonrpc: '2.0', id: 2, method: 'tools/list' },
          {
            jsonrpc: '2.0',
            id: 3,
            method: 'tools/call',
            params: { name: 'catalogue_tool', arguments: { query: 'example' } },
          },
          { jsonrpc: '2.0', id: 4, method: 'ping' },
        ],
        { accept },
      )

      expect(response.status).toBe(200)
      const expected = [
        { jsonrpc: '2.0', id: 2, result: { tools } },
        {
          jsonrpc: '2.0',
          id: 3,
          result: {
            isError: true,
            structuredContent: { code: 'NOT_READY' },
            content: [{ type: 'text', text: '{"code":"NOT_READY"}' }],
          },
        },
        { jsonrpc: '2.0', id: 4, result: {} },
      ]
      // Older FastMCP accepts this header but replies with JSON. Newer releases emit SSE.
      if (response.headers.get('content-type') === 'text/event-stream') {
        expect(accept).toBe('text/event-stream')
        const frames = (await response.text()).split('\n\n')
        expect(frames.pop()).toBe('')
        expect(
          frames.map((frame) => {
            expect(frame.startsWith('data: ')).toBe(true)
            return JSON.parse(frame.slice('data: '.length))
          }),
        ).toEqual(expected)
      } else {
        expect(response.headers.get('content-type')).toBe('application/json')
        expect(await response.json()).toEqual(expected)
      }
    },
  )
})
