import { describe, expect, it } from 'vitest'
import * as z from 'zod'
import { createToolCatalogue, toolRefusal } from '../index'
import { fixture } from './oauth-fixture.test-support'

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

function annotatedFixture() {
  return fixture(undefined, {
    register(server) {
      catalogue.registerAll(server)
      server.addTool({
        name: 'direct_tool',
        description: 'Direct tool',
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
    description: 'Direct tool',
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
